// 툴 콜링 어댑터 HTTP 서버
//   /api/chat              Ollama 형식 (OPCT 등)
//   /v1/chat/completions   OpenAI 형식 (n8n, Continue 등)
//   /adapter/status        상태·최근 기록·모델별 기억
//   그 밖의 모든 주소       모델 서버로 그대로 전달 (/api/tags, /api/embed, /api/generate …)
//
// 도구가 없는 요청은 해석·변환 없이 그대로 전달 → 일반 대화·임베딩에는 영향 없음

import http from 'node:http';
import path from 'node:path';
import { loadConfig, dataDir, VERSION } from './config.mjs';
import { ModelProfiles } from './profiles.mjs';
import { createOllamaBackend } from './backend/ollama.mjs';
import { createLmStudioBackend } from './backend/lmstudio.mjs';
import { openRequest, UpstreamError } from './backend/http.mjs';
import { normalizeTools } from './core/tool-schema.mjs';
import { normalizeMessages, compactToolResults } from './core/messages.mjs';
import { isContextLengthError } from './core/guards.mjs';
import { payloadChars } from './backend/ollama.mjs';
import { runToolChat } from './engine.mjs';

const HOP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer', 'host', 'content-length']);

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('요청 본문이 너무 큽니다')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function time() {
  return new Date().toTimeString().slice(0, 8);
}

export function createAdapterServer(overrides = {}) {
  const cfg = loadConfig(overrides);
  const profiles = new ModelProfiles(overrides.profilesFile === undefined ? path.join(dataDir(), 'models.json') : overrides.profilesFile);
  const log = (msg) => { if (cfg.logRequests) console.log(`[${time()}] ${msg}`); };
  const backend = cfg.upstreamKind === 'lmstudio' ? createLmStudioBackend(cfg, profiles, log) : createOllamaBackend(cfg, profiles, log);
  const startedAt = Date.now();
  const recent = [];
  const counters = { passthrough: 0, toolRequests: 0, toolCalls: 0, finalAnswers: 0, fixed: 0, errors: 0, fallbackPassthrough: 0 };

  function record(entry) {
    recent.unshift({ at: new Date().toISOString(), ...entry });
    if (recent.length > 100) recent.pop();
  }

  // ── 그대로 전달 ───────────────────────────────────────────────────────
  async function passthrough(req, res, bodyBuf) {
    counters.passthrough += 1;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_HEADERS.has(k.toLowerCase())) headers[k] = v;
    if (bodyBuf && bodyBuf.length) headers['content-length'] = bodyBuf.length;
    const ctrl = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });
    try {
      const up = await openRequest(`${cfg.upstream}${req.url}`, { method: req.method, headers, body: bodyBuf && bodyBuf.length ? bodyBuf : null, signal: ctrl.signal });
      const outHeaders = {};
      for (const [k, v] of Object.entries(up.headers)) if (!HOP_HEADERS.has(k.toLowerCase())) outHeaders[k] = v;
      res.writeHead(up.status, outHeaders);
      up.res.pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      } else {
        res.destroy();
      }
    }
  }

  // ── 도구 없는 Ollama 대화: 평소엔 그대로 전달, 컨텍스트가 모자랄 때만 num_ctx·압축을 적용 ────────
  async function handlePlainChat(req, res, bodyBuf, body) {
    counters.passthrough += 1;
    const model = String(body.model || '');
    const ctrl = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });
    let b = body;
    let changed = false;
    const chars = payloadChars(body.messages, null);
    let plan = await backend.planContext(model, chars, body.options || {});
    for (const level of [{ keepLast: 4000, others: 400 }, { keepLast: 1500, others: 150 }]) {
      if (!plan.overflow) break;
      const c = compactToolResults(b.messages || [], level);
      if (!c.saved) break;
      b = { ...b, messages: c.messages };
      changed = true;
      log(`${model}: (도구 없는 요청) 한도를 넘어 오래된 도구 결과를 줄임 (${Math.round(c.saved / 1000)}천자)`);
      plan = await backend.planContext(model, payloadChars(b.messages, null), b.options || {});
    }
    if (plan.numCtx && !(b.options && b.options.num_ctx)) {
      b = { ...b, options: { ...(b.options || {}), num_ctx: plan.numCtx } };
      changed = true;
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const buf = changed ? Buffer.from(JSON.stringify(b)) : bodyBuf;
      const up = await openRequest(`${cfg.upstream}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': buf.length },
        body: buf,
        signal: ctrl.signal,
      });
      if (up.status === 400 || up.status === 500) {
        let text = '';
        for await (const c of up.res) text += c;
        if (isContextLengthError({ status: up.status, bodyText: text })) {
          const cur = Number(b.options?.num_ctx) || 0;
          const next = await backend.growContext(model, payloadChars(b.messages, null), cur);
          if (next) {
            b = { ...b, options: { ...(b.options || {}), num_ctx: next } };
            changed = true;
            continue;
          }
          const c = compactToolResults(b.messages || [], { keepLast: 1500, others: 150 });
          if (c.saved && attempt < 3) {
            b = { ...b, messages: c.messages };
            changed = true;
            log(`${model}: (도구 없는 요청) 컨텍스트 한도에서도 모자라 오래된 도구 결과를 줄이고 다시 요청`);
            continue;
          }
          text = JSON.stringify({ error: `컨텍스트(모델이 한 번에 읽을 수 있는 길이)가 부족합니다 — 현재 ${cur || '서버 기본값'} 토큰, 질문 약 ${plan.estTokens.toLocaleString()} 토큰. Ollama 의 Context length 를 늘리거나 더 긴 컨텍스트를 지원하는 모델을 쓰세요. (원문: ${text.slice(0, 200)})` });
        }
        res.writeHead(up.status, { 'Content-Type': 'application/json' });
        res.end(text);
        return;
      }
      const outHeaders = {};
      for (const [k, v] of Object.entries(up.headers)) if (!HOP_HEADERS.has(k.toLowerCase())) outHeaders[k] = v;
      res.writeHead(up.status, outHeaders);
      up.res.pipe(res);
      return;
    }
  }

  // ── 응답 쓰기 도우미: 오래 걸리면 연결 유지 신호를 보냄 ─────────────────────
  function makeResponder(res, { stream, flavor, model }) {
    // flavor: 'ollama' | 'openai'
    let timer = null;
    let started = false;
    const created = Math.floor(Date.now() / 1000);
    const id = `chatcmpl-${Date.now().toString(36)}`;

    const startStream = () => {
      if (started) return;
      started = true;
      res.writeHead(200, flavor === 'openai'
        ? { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }
        : { 'Content-Type': 'application/x-ndjson' });
    };
    const ping = () => {
      if (res.writableEnded) return;
      if (stream) {
        startStream();
        if (flavor === 'openai') res.write(': keepalive\n\n');
        else res.write(`${JSON.stringify({ model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '' }, done: false })}\n`);
      } else {
        // 일반 응답: 머리글을 먼저 보내고 빈칸을 보냄 (JSON 은 앞의 빈칸을 무시하므로 앱은 정상으로 읽음)
        if (!started) { started = true; res.writeHead(200, { 'Content-Type': 'application/json' }); }
        res.write(' ');
      }
    };
    if (stream) {
      startStream();
      timer = setInterval(ping, cfg.keepaliveEveryMs);
    } else {
      timer = setTimeout(function first() {
        ping();
        timer = setInterval(ping, cfg.keepaliveEveryMs);
      }, cfg.keepaliveAfterMs);
    }
    const stop = () => { clearTimeout(timer); clearInterval(timer); };

    return {
      get headersSent() { return started; },
      success(result, adapterMeta) {
        stop();
        if (res.writableEnded) return;
        const { content, toolCalls, stats } = result;
        if (flavor === 'ollama') {
          const message = { role: 'assistant', content: content || '' };
          if (toolCalls.length) message.tool_calls = toolCalls.map((tc) => ({ id: tc.id, function: { name: tc.name, arguments: tc.arguments } }));
          const doneObj = {
            model, created_at: new Date().toISOString(), done: true, done_reason: 'stop', ...stats, adapter: adapterMeta,
          };
          if (stream) {
            startStream();
            res.write(`${JSON.stringify({ model, created_at: new Date().toISOString(), message, done: false })}\n`);
            res.end(`${JSON.stringify({ ...doneObj, message: { role: 'assistant', content: '' } })}\n`);
          } else {
            if (!started) res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ...doneObj, message }));
          }
          return;
        }
        // OpenAI 형식
        const oaCalls = toolCalls.map((tc, i) => ({ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) } }));
        const finish = toolCalls.length ? 'tool_calls' : 'stop';
        const usage = { prompt_tokens: stats.prompt_eval_count || 0, completion_tokens: stats.eval_count || 0, total_tokens: (stats.prompt_eval_count || 0) + (stats.eval_count || 0) };
        if (stream) {
          startStream();
          const delta = { role: 'assistant', content: content || '' };
          if (oaCalls.length) delta.tool_calls = oaCalls;
          res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage, adapter: adapterMeta })}\n\n`);
          res.end('data: [DONE]\n\n');
        } else {
          const message = { role: 'assistant', content: oaCalls.length && !content ? null : (content || '') };
          if (oaCalls.length) message.tool_calls = oaCalls.map(({ index, ...rest }) => rest);
          if (!started) res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: finish }], usage, adapter: adapterMeta }));
        }
      },
      failure(err) {
        stop();
        if (res.writableEnded) return;
        const msg = String(err?.message || err);
        const status = err instanceof UpstreamError && err.status >= 400 ? err.status : 500;
        const errObj = flavor === 'openai' ? { error: { message: msg, type: 'adapter_error', code: err?.code || null } } : { error: msg };
        if (!started) {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(errObj));
        } else if (stream && flavor === 'openai') {
          res.end(`data: ${JSON.stringify(errObj)}\n\n`);
        } else if (stream) {
          res.end(`${JSON.stringify(errObj)}\n`);
        } else {
          res.end(JSON.stringify(errObj));
        }
      },
      stop,
    };
  }

  // ── 도구가 있는 대화 ───────────────────────────────────────────────────
  async function handleToolChat(req, res, bodyBuf, body, flavor) {
    counters.toolRequests += 1;
    const t0 = Date.now();
    const model = String(body.model || '');
    const stream = flavor === 'openai' ? body.stream === true : body.stream !== false; // Ollama 는 기본이 스트리밍
    const ctrl = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });
    const responder = makeResponder(res, { stream, flavor, model });
    const options = flavor === 'openai'
      ? { ...(body.temperature !== undefined ? { temperature: body.temperature } : {}), ...(body.top_p !== undefined ? { top_p: body.top_p } : {}) }
      : { ...(body.options || {}) };
    let result;
    try {
      result = await runToolChat({
        cfg,
        profiles,
        backend,
        model,
        messages: normalizeMessages(body.messages),
        tools: normalizeTools(body.tools),
        options,
        think: flavor === 'ollama' ? body.think : undefined,
        keepAlive: flavor === 'ollama' ? body.keep_alive : undefined,
        signal: ctrl.signal,
        deadline: cfg.clientTimeoutMs > 0 ? t0 + cfg.clientTimeoutMs : 0,
        log,
      });
    } catch (err) {
      counters.errors += 1;
      // 어댑터 자체의 예상 못 한 오류(모델 서버 오류가 아님)면, 아직 아무것도 보내지 않았을 때 원래 요청을 그대로 전달
      if (!(err instanceof UpstreamError) && err?.code !== 'E_CONTEXT_FULL' && !responder.headersSent && err?.name !== 'AbortError') {
        responder.stop();
        counters.fallbackPassthrough += 1;
        log(`⚠️ 어댑터 내부 오류로 원래 요청을 그대로 전달합니다: ${err?.message || err}`);
        return passthrough(req, res, bodyBuf);
      }
      log(`❌ ${model} · ${err?.message || err}`);
      record({ model, flavor, ok: false, error: String(err?.message || err), elapsed_ms: Date.now() - t0, mode: profiles.decideMode(model, cfg), num_ctx: profiles.get(model).numCtx || 0, cpu_offload_pct: profiles.get(model).cpuOffloadPct ?? null });
      responder.failure(err);
      return;
    }
    const totalMs = Date.now() - t0;
    const overheadMs = Math.max(0, totalMs - result.info.upstreamMs);
    const meta = {
      mode: result.info.mode,
      model_calls: result.info.calls,
      retries: result.info.retries,
      fixes: result.info.fixes,
      upstream_ms: result.info.upstreamMs,
      overhead_ms: overheadMs,
    };
    if (result.toolCalls.length) counters.toolCalls += 1; else counters.finalAnswers += 1;
    if (result.info.fixes.length) counters.fixed += 1;
    const what = result.toolCalls.length ? `도구 ${result.toolCalls.map((c) => c.name).join(', ')}` : '답';
    log(`${model} · ${result.info.mode === 'json' ? 'JSON' : '기본'} · ${what} · 모델 ${(result.info.upstreamMs / 1000).toFixed(1)}초 · 어댑터 ${overheadMs}ms${result.info.fixes.length ? ` · 보정: ${result.info.fixes.join(' / ')}` : ''}`);
    record({ model, flavor, ok: true, ...meta, result: what });
    responder.success(result, meta);
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/adapter/status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        name: 'opct-tool-adapter', version: VERSION, upstream: cfg.upstream, upstreamKind: cfg.upstreamKind, mode: cfg.mode,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000), counters, recent: recent.slice(0, 30), models: profiles.all(),
      }, null, 2));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/adapter/shutdown') {
      // 업데이트·제거 때 기존 어댑터를 끄는 용도. 같은 컴퓨터에서 온 요청만 받음
      const ra = String(req.socket.remoteAddress || '');
      if (!/^(127\.|::1$|::ffff:127\.)/.test(ra) || typeof overrides.onShutdown !== 'function') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":"forbidden"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      setTimeout(() => overrides.onShutdown(), 100);
      return;
    }
    const bodyBuf = (req.method === 'POST' || req.method === 'PUT') ? await readBody(req) : null;
    const isChat = req.method === 'POST' && (url.pathname === '/api/chat' || url.pathname === '/v1/chat/completions');
    if (isChat) {
      let body = null;
      try { body = JSON.parse(bodyBuf.toString('utf8')); } catch { body = null; }
      if (body && Array.isArray(body.tools) && body.tools.length > 0) {
        return handleToolChat(req, res, bodyBuf, body, url.pathname === '/api/chat' ? 'ollama' : 'openai');
      }
      if (body && url.pathname === '/api/chat' && backend.planContext && Array.isArray(body.messages)) {
        try {
          return await handlePlainChat(req, res, bodyBuf, body);
        } catch (err) {
          if (res.headersSent) { res.destroy(); return; }
          log(`⚠️ 도구 없는 요청 처리 중 오류 → 그대로 전달: ${err?.message || err}`);
          // 아래에서 그대로 전달
        }
      }
    }
    return passthrough(req, res, bodyBuf);
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      } else {
        res.destroy();
      }
    });
  });
  server.requestTimeout = 0; // 긴 모델 응답을 서버가 먼저 끊지 않게
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  return { server, cfg, profiles, counters };
}
