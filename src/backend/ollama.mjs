// Ollama /api/chat 백엔드
//  - 항상 스트리밍으로 받아서 모음 (긴 응답도 끊기지 않게, 멈춤 감지 가능)
//  - 컨텍스트 자동 처리 (모델마다 다름):
//      1) 모델이 원래 읽을 수 있는 최대 길이를 /api/show 로 알아내 기억
//      2) 모델별 "글자당 토큰" 비율을 실제 응답의 토큰 수로 배워 둠
//      3) 보내기 전에 필요한 토큰 수를 예측해 num_ctx 를 정함 (모델 한도 · 설정 한도 안에서, 늘리기만 함)
//      4) 그래도 "컨텍스트 부족" 오류가 오면 늘려서 다시 요청
//  - think 옵션을 거부하는 모델이면 빼고 다시 요청
import { postJson, openRequest, UpstreamError } from './http.mjs';
import { isContextLengthError, isThinkRejected } from '../core/guards.mjs';

export const OLLAMA_SMALL_DEFAULT_CTX = 4096; // GPU 메모리가 적은 PC 에서 Ollama 가 기본으로 여는 길이
const DEFAULT_CHARS_PER_TOKEN = 2.5; // 한글·JSON 섞인 글의 보수적인 어림값
const CTX_STEP = 8192;

function roundUp(n, step) {
  return Math.ceil(n / step) * step;
}

/** 보낼 내용의 글자 수 (토큰 예측용: 대화 + 도구 정의) */
export function payloadChars(messages, tools) {
  return JSON.stringify(messages || []).length + (tools && tools.length ? JSON.stringify(tools).length : 0);
}

/** (예전 방식 호환) 글자 수로 필요한 컨텍스트 어림 */
export function estimateNeededCtx(chars, current, maxCtx, charsPerToken = DEFAULT_CHARS_PER_TOKEN) {
  const est = Math.ceil((Number(chars) || 0) / charsPerToken * 1.2) + 2048;
  let want = Math.max(est, 16384, current ? current * 2 : 0);
  want = roundUp(want, 4096);
  return Math.min(want, maxCtx);
}

function toStats(last) {
  const ns = (v) => Number(v || 0);
  return {
    total_duration: ns(last?.total_duration),
    load_duration: ns(last?.load_duration),
    prompt_eval_count: ns(last?.prompt_eval_count),
    prompt_eval_duration: ns(last?.prompt_eval_duration),
    eval_count: ns(last?.eval_count),
    eval_duration: ns(last?.eval_duration),
  };
}

export function createOllamaBackend(cfg, profiles, log = () => {}) {
  const url = `${cfg.upstream}/api/chat`;
  const pendingInfo = new Map();

  /** 모델이 GPU 에 다 안 들어가 일부가 CPU 에서 도는지 (/api/ps). 0~100 (%), 모르면 null */
  async function checkOffload(model) {
    try {
      const { status, res } = await openRequest(`${cfg.upstream}/api/ps`, { method: 'GET' });
      let text = '';
      for await (const c of res) text += c;
      if (status !== 200) return null;
      const m = (JSON.parse(text).models || []).find((x) => x.name === model || x.model === model);
      if (!m || !m.size) return null;
      const pct = Math.max(0, Math.round((1 - Number(m.size_vram || 0) / Number(m.size)) * 100));
      const prev = profiles.get(model).cpuOffloadPct;
      profiles.update(model, { cpuOffloadPct: pct, ctxLoaded: Number(m.context_length) || undefined });
      if (pct >= 10 && prev !== pct) log(`⚠️ ${model}: 모델의 약 ${pct}% 가 CPU 에서 돌고 있어 느립니다 (GPU 메모리 부족). 더 작은 모델이나 더 작은 컨텍스트를 권장합니다.`);
      return pct;
    } catch {
      return null;
    }
  }

  /** 모델이 원래 읽을 수 있는 최대 길이 (모르면 0). 처음 한 번만 /api/show 로 물어보고 기억 */
  async function modelMaxCtx(model) {
    const p = profiles.get(model);
    if (typeof p.maxCtx === 'number') return p.maxCtx;
    if (!pendingInfo.has(model)) {
      pendingInfo.set(model, (async () => {
        try {
          const r = await postJson(`${cfg.upstream}/api/show`, { model }, { stream: false, totalTimeoutMs: 10_000 });
          const info = r.json?.model_info || {};
          const key = Object.keys(info).find((k) => /\.context_length$/.test(k));
          const max = key ? Number(info[key]) || 0 : 0;
          profiles.update(model, { maxCtx: max });
          if (max) log(`${model}: 모델 최대 컨텍스트 ${max.toLocaleString()} 토큰 확인`);
          return max;
        } catch {
          profiles.update(model, { maxCtx: 0 });
          return 0;
        } finally {
          pendingInfo.delete(model);
        }
      })());
    }
    return pendingInfo.get(model);
  }

  /**
   * 보내기 전 계획: 필요한 토큰 수를 예측해 쓸 num_ctx 와, 한도를 넘어 줄여야 하는지 알려 줌
   * @returns {{numCtx:number, cap:number, estTokens:number, overflow:boolean}}
   */
  async function planContext(model, chars, options = {}) {
    if (cfg.numCtx) return { numCtx: cfg.numCtx, cap: cfg.numCtx, estTokens: 0, overflow: false };
    const p = profiles.get(model);
    const ratio = p.charsPerToken || DEFAULT_CHARS_PER_TOKEN;
    const reserve = Number(options?.num_predict) > 0 ? Number(options.num_predict) : 2048; // 답 쓸 자리
    const estTokens = Math.ceil(chars / ratio) + reserve;
    const modelMax = await modelMaxCtx(model);
    const cap = Math.max(OLLAMA_SMALL_DEFAULT_CTX, Math.min(modelMax || Infinity, cfg.maxNumCtx));
    const current = Number(options?.num_ctx) || p.numCtx || 0;
    let numCtx = current;
    if (estTokens > Math.max(current, OLLAMA_SMALL_DEFAULT_CTX)) {
      numCtx = Math.min(roundUp(estTokens * 1.1, CTX_STEP), cap);
      if (numCtx > (p.numCtx || 0)) {
        profiles.update(model, { numCtx });
        log(`${model}: 질문 약 ${estTokens.toLocaleString()} 토큰 예상 → 컨텍스트 ${numCtx.toLocaleString()} 로 미리 맞춤`);
      }
    }
    return { numCtx, cap, estTokens, overflow: estTokens > cap };
  }

  /** 실제 토큰 수로 모델별 글자당 토큰 비율을 배움 (캐시로 일부만 센 경우는 제외) */
  function learnRatio(model, chars, promptTokens) {
    if (!chars || !promptTokens || promptTokens < 200) return;
    const p = profiles.get(model);
    const prev = p.charsPerToken || DEFAULT_CHARS_PER_TOKEN;
    if (promptTokens < (chars / prev) * 0.5) return; // 앞부분 재사용으로 일부만 센 것 → 비율 계산에 안 씀
    const r = Math.max(0.8, Math.min(5, chars / promptTokens));
    // 보수적으로: 토큰이 더 많이 나오는 쪽(작은 비율)에 가깝게
    const next = Math.round((p.charsPerToken ? Math.min(p.charsPerToken, (p.charsPerToken * 3 + r) / 4) : r) * 100) / 100;
    if (next !== p.charsPerToken) profiles.update(model, { charsPerToken: next });
  }

  /** 컨텍스트 오류 뒤 한 단계 늘리기 (늘릴 수 없으면 0) */
  async function growContext(model, chars, current) {
    const modelMax = await modelMaxCtx(model);
    const cap = Math.min(modelMax || Infinity, cfg.maxNumCtx);
    const ratio = profiles.get(model).charsPerToken || DEFAULT_CHARS_PER_TOKEN;
    const next = Math.min(Math.max(estimateNeededCtx(chars, current, cap, ratio), current ? current * 2 : 0), cap);
    if (next <= current) return 0;
    profiles.update(model, { numCtx: next });
    log(`${model}: 컨텍스트 부족 → ${next.toLocaleString()} 로 늘려 다시 요청 (메모리를 더 씀)`);
    return next;
  }

  async function chat({ model, messages, tools = null, format = null, options = {}, think, keepAlive, signal, timeLimitMs = 0 }) {
    const body = {
      model,
      messages,
      stream: true,
      options: { ...(options || {}) },
      ...(tools && tools.length ? { tools } : {}),
      ...(format ? { format } : {}),
      ...(think !== undefined ? { think } : {}),
      ...(keepAlive !== undefined ? { keep_alive: keepAlive } : {}),
    };
    const chars = payloadChars(messages, tools);
    const plan = await planContext(model, chars, body.options);
    if (plan.numCtx && !body.options.num_ctx) body.options.num_ctx = plan.numCtx;

    for (let attempt = 0; attempt < 6; attempt++) {
      let content = '';
      let thinking = '';
      const toolCalls = [];
      let last = null;
      try {
        const r = await postJson(url, body, {
          stream: true,
          firstTokenTimeoutMs: timeLimitMs ? Math.min(cfg.firstTokenTimeoutMs, timeLimitMs) : cfg.firstTokenTimeoutMs,
          idleTimeoutMs: cfg.idleTimeoutMs,
          ...(timeLimitMs ? { totalTimeoutMs: timeLimitMs } : {}),
          signal,
          onLine: (o) => {
            const m = o.message || {};
            if (typeof m.content === 'string') content += m.content;
            if (typeof m.thinking === 'string') thinking += m.thinking;
            if (Array.isArray(m.tool_calls)) toolCalls.push(...m.tool_calls);
            last = o;
          },
        });
        const stats = toStats(last);
        learnRatio(model, chars, stats.prompt_eval_count);
        if (r.totalMs > 20_000) checkOffload(model); // 느리면 CPU 로 넘어갔는지 확인 (기다리지 않음)
        return {
          content,
          thinking,
          toolCalls: toolCalls
            .filter((tc) => tc && (tc.function?.name || tc.name))
            .map((tc) => ({ name: String(tc.function?.name || tc.name), arguments: parseArgs(tc.function?.arguments ?? tc.arguments) })),
          stats,
          upstreamMs: r.totalMs,
          firstMs: r.firstMs,
          numCtx: Number(body.options.num_ctx) || 0,
        };
      } catch (err) {
        if (isThinkRejected(err) && 'think' in body) {
          delete body.think;
          continue;
        }
        if (isContextLengthError(err) && !cfg.numCtx) {
          const next = await growContext(model, chars, Number(body.options.num_ctx) || 0);
          if (next) {
            body.options.num_ctx = next;
            continue;
          }
          err.code = 'E_CONTEXT_FULL';
        }
        if (['ETIMEDOUT', 'E_FIRST_TOKEN_TIMEOUT', 'E_IDLE_TIMEOUT'].includes(err?.code)) {
          // 시간 초과: 원인 힌트를 붙여서 돌려줌
          const pct = await checkOffload(model);
          const ctx = Number(body.options.num_ctx) || 0;
          const why = [];
          if (pct != null && pct >= 10) why.push(`모델의 약 ${pct}% 가 CPU 에서 돌고 있음 (GPU 메모리 부족 → 더 작은 모델 권장)`);
          if (ctx >= 16384) why.push(`컨텍스트 ${ctx.toLocaleString()} 토큰으로 질문이 김 (도구 결과·웹 화면 내용이 쌓임)`);
          const tail = why.length ? ` 원인으로 보이는 것: ${why.join(' / ')}.` : ' 이 PC 에 비해 모델이 크거나 다른 작업이 같은 모델 서버를 쓰고 있을 수 있습니다.';
          const e2 = new UpstreamError(`${model}: ${err.message}.${tail}`, { code: err.code });
          e2.status = 504;
          throw e2;
        }
        throw err;
      }
    }
    throw new Error('Ollama 재시도 한도를 넘었습니다.');
  }

  return { kind: 'ollama', chat, planContext, growContext, learnRatio, modelMaxCtx, checkOffload };
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
  }
  return {};
}
