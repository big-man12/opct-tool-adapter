// 가짜 모델 서버를 띄워 어댑터 전체 흐름을 시험 (실제 Ollama 불필요)
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAdapterServer } from '../src/server.mjs';

// ── 가짜 Ollama / LM Studio ─────────────────────────────────────────────
// script(body, req) → { status, json } | { status, text } | { stream: [lines], delayMs } | { content, tool_calls, delayMs }
async function fakeUpstream(script) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ path: req.url, body });
      const r = await script(body, req, calls.length);
      if (r.delayMs) await new Promise((ok) => setTimeout(ok, r.delayMs));
      if (r.status && r.status !== 200) {
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        res.end(r.text || JSON.stringify(r.json || {}));
        return;
      }
      if (r.json) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(r.json)); return; }
      // /api/chat 응답
      const message = { role: 'assistant', content: r.content || '', ...(r.tool_calls ? { tool_calls: r.tool_calls } : {}) };
      const stats = { total_duration: 2e9, prompt_eval_count: 500, prompt_eval_duration: 1e9, eval_count: 30, eval_duration: 1e9 };
      if (body?.stream) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        const text = message.content;
        for (let i = 0; i < text.length; i += 8) res.write(`${JSON.stringify({ message: { role: 'assistant', content: text.slice(i, i + 8) }, done: false })}\n`);
        if (message.tool_calls) res.write(`${JSON.stringify({ message: { role: 'assistant', content: '', tool_calls: message.tool_calls }, done: false })}\n`);
        res.end(`${JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, ...stats })}\n`);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message, done: true, ...stats }));
      }
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(ok); }) };
}

async function startAdapter(upstream, extra = {}) {
  const { server } = createAdapterServer({ upstream, port: 0, profilesFile: null, logRequests: false, ...extra });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(ok); }) };
}

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

const TOOLS = [
  { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' }, max_chars: { type: 'number' } }, required: ['file_path'] } } },
  { type: 'function', function: { name: 'write_file', description: 'Write a file', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } } },
];
const USER = [{ role: 'user', content: 'a.txt 읽어 줘' }];
const lastUserText = (body) => String(body.messages[body.messages.length - 1]?.content || '');

async function withPair(script, fn, extra) {
  const up = await fakeUpstream(script);
  const ad = await startAdapter(up.url, extra);
  try { await fn(ad, up); } finally { await ad.close(); await up.close(); }
}

test('도구 없는 요청과 다른 주소는 손대지 않고 그대로 전달', async () => {
  await withPair((body, req) => (req.url === '/api/tags' ? { json: { models: [{ name: 'm1' }] } } : { content: '안녕' }), async (ad, up) => {
    const tags = await (await fetch(`${ad.url}/api/tags`)).json();
    assert.deepEqual(tags, { models: [{ name: 'm1' }] });
    const body = { model: 'm1', messages: [{ role: 'user', content: 'hi' }], stream: false, options: { temperature: 0.1 } };
    const r = await post(`${ad.url}/api/chat`, body);
    assert.equal(r.json.message.content, '안녕');
    assert.deepEqual(up.calls[1].body, body, '본문이 그대로 전달돼야 함');
  });
});

test('기본 툴 콜링 모델: 정상 호출은 그대로 통과 (인자 검사 후)', async () => {
  await withPair(() => ({ tool_calls: [{ function: { name: 'read_file', arguments: { file_path: 'a.txt', max_chars: '100' } } }] }), async (ad, up) => {
    const r = await post(`${ad.url}/api/chat`, { model: 'qwen3:8b', messages: USER, tools: TOOLS, stream: false });
    assert.equal(r.status, 200);
    const tc = r.json.message.tool_calls[0];
    assert.equal(tc.function.name, 'read_file');
    assert.deepEqual(tc.function.arguments, { file_path: 'a.txt', max_chars: 100 }, '"100" → 100 으로 고침');
    assert.equal(r.json.adapter.mode, 'native');
    assert.ok(up.calls[0].body.tools, '기본 방식은 tools 를 그대로 보냄');
  });
});

test('도구 미지원 모델(400) → JSON 방식으로 바꿔 표준 도구 호출로 돌려주고, 다음엔 바로 JSON 방식', async () => {
  await withPair((body) => {
    if (body.tools) return { status: 400, text: '{"error":"registry.ollama.ai/library/exaone3.5:32b does not support tools"}' };
    return { content: '{"action":"call_tool","tool":"read_file","arguments":{"file_path":"a.txt"}}' };
  }, async (ad, up) => {
    const r1 = await post(`${ad.url}/api/chat`, { model: 'exaone3.5:32b', messages: USER, tools: TOOLS, stream: false });
    assert.equal(r1.json.message.tool_calls[0].function.name, 'read_file');
    assert.equal(r1.json.adapter.mode, 'json');
    assert.ok(up.calls[1].body.format?.anyOf, '정밀 양식으로 요청');
    const before = up.calls.length;
    await post(`${ad.url}/api/chat`, { model: 'exaone3.5:32b', messages: USER, tools: TOOLS, stream: false });
    assert.equal(up.calls.length - before, 1, '두 번째부터는 실패 없이 한 번에');
    assert.ok(!up.calls[before].body.tools);
  });
});

test('빈 인자 호출은 돌려주지 않고 이유를 알려 다시 받음', async () => {
  await withPair((body) => {
    if (lastUserText(body).includes('[Format error]')) {
      assert.match(lastUserText(body), /file_path/);
      return { content: '{"action":"call_tool","tool":"read_file","arguments":{"file_path":"a.txt"}}' };
    }
    return { content: '{"action":"call_tool","tool":"read_file","arguments":{}}' };
  }, async (ad) => {
    const r = await post(`${ad.url}/api/chat`, { model: 'gemma3:12b', messages: USER, tools: TOOLS, stream: false });
    assert.deepEqual(r.json.message.tool_calls[0].function.arguments, { file_path: 'a.txt' });
    assert.equal(r.json.adapter.retries, 1);
  });
});

test('본문에 JSON으로 적은 도구 호출도 표준 도구 호출로 바꿈', async () => {
  await withPair(() => ({ content: '확인할게요.\n```json\n{"name":"read_file","arguments":{"file_path":"a.txt"}}\n```' }), async (ad) => {
    const r = await post(`${ad.url}/api/chat`, { model: 'mistral-small:24b', messages: USER, tools: TOOLS, stream: false });
    assert.equal(r.json.message.tool_calls[0].function.name, 'read_file');
    assert.equal(r.json.message.content, '');
    assert.ok(r.json.adapter.fixes.some((f) => f.includes('본문')));
  });
});

test('"이제 ~하겠습니다" 처럼 말로만 진행하면 JSON 방식으로 다시 받아 도구 호출로', async () => {
  await withPair((body) => {
    if (body.tools) return { content: 'a.txt 파일을 찾았습니다. 이제 파일을 읽어 확인하겠습니다.' };
    assert.match(lastUserText(body), /Do not describe/);
    return { content: '{"action":"call_tool","tool":"read_file","arguments":{"file_path":"a.txt"}}' };
  }, async (ad) => {
    const r = await post(`${ad.url}/api/chat`, { model: 'mistral-small:24b', messages: USER, tools: TOOLS, stream: false });
    assert.equal(r.json.message.tool_calls[0].function.name, 'read_file');
  });
});

test('컨텍스트 부족이면 num_ctx 를 늘려 다시 요청', async () => {
  await withPair((body) => {
    if ((body.options?.num_ctx || 4096) < 16384) return { status: 400, text: '{"error":"the prompt is longer than the context length currently available to the model"}' };
    return { content: '{"action":"call_tool","tool":"read_file","arguments":{"file_path":"a.txt"}}' };
  }, async (ad, up) => {
    const r = await post(`${ad.url}/api/chat`, { model: 'gemma4:26b', messages: USER, tools: TOOLS, stream: false });
    assert.equal(r.status, 200);
    assert.ok(up.calls.at(-1).body.options.num_ctx >= 16384);
  });
});

test('Ollama 스트리밍 요청에는 NDJSON 으로, 마지막 줄 done:true', async () => {
  await withPair(() => ({ content: '{"action":"call_tool","tool":"write_file","arguments":{"file_path":"b.txt","content":"x"}}' }), async (ad) => {
    const r = await post(`${ad.url}/api/chat`, { model: 'gemma3:4b', messages: USER, tools: TOOLS });
    const lines = r.text.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.at(-1).done, true);
    const withCalls = lines.find((l) => l.message?.tool_calls);
    assert.equal(withCalls.message.tool_calls[0].function.name, 'write_file');
  });
});

test('오래 걸리는 일반 응답: 연결 유지용 빈칸을 보낸 뒤 JSON (앱은 정상으로 읽음)', async () => {
  await withPair(() => ({ content: '{"action":"final_answer","answer":"끝"}', delayMs: 400 }), async (ad) => {
    const r = await post(`${ad.url}/api/chat`, { model: 'gemma3:4b', messages: USER, tools: TOOLS, stream: false });
    assert.ok(r.text.startsWith(' '), '앞에 빈칸이 있어야 함');
    assert.equal(r.json.message.content, '끝');
  }, { keepaliveAfterMs: 50, keepaliveEveryMs: 50 });
});

test('OpenAI 형식: 이전 도구 호출·결과가 있는 대화도 변환, 결과는 OpenAI tool_calls', async () => {
  await withPair((body) => {
    const roles = body.messages.map((m) => m.role);
    assert.ok(!roles.includes('tool'), 'JSON 방식에서는 tool 역할을 쓰지 않음');
    assert.match(lastUserText(body), /\[Tool result - read_file\]/);
    return { content: '{"action":"call_tool","tool":"write_file","arguments":{"file_path":"b.txt","content":"hello"}}' };
  }, async (ad) => {
    const r = await post(`${ad.url}/v1/chat/completions`, {
      model: 'gemma3:12b',
      tools: TOOLS,
      messages: [
        { role: 'user', content: 'a.txt 를 b.txt 로 복사' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"file_path":"a.txt"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'hello' },
      ],
    });
    const choice = r.json.choices[0];
    assert.equal(choice.finish_reason, 'tool_calls');
    assert.equal(choice.message.tool_calls[0].function.name, 'write_file');
    assert.deepEqual(JSON.parse(choice.message.tool_calls[0].function.arguments), { file_path: 'b.txt', content: 'hello' });
  });
});

test('OpenAI 스트리밍(SSE) 응답', async () => {
  await withPair(() => ({ content: '{"action":"final_answer","answer":"완료"}' }), async (ad) => {
    const r = await post(`${ad.url}/v1/chat/completions`, { model: 'gemma3:12b', tools: TOOLS, messages: USER, stream: true });
    assert.ok(r.text.trim().endsWith('data: [DONE]'));
    const first = JSON.parse(r.text.split('\n').find((l) => l.startsWith('data: {')).slice(6));
    assert.equal(first.choices[0].delta.content, '완료');
  });
});

test('같은 호출을 3번 연달아 하려 하면 그 도구를 잠시 빼서 다음 단계로', async () => {
  await withPair((body) => {
    if (body.tools) return { tool_calls: [{ function: { name: 'read_file', arguments: { file_path: 'a.txt' } } }] };
    const names = (body.format?.anyOf || []).map((v) => v.properties.tool?.enum?.[0]).filter(Boolean);
    assert.ok(!names.includes('read_file'), 'read_file 이 빠져 있어야 함');
    return { content: '{"action":"call_tool","tool":"write_file","arguments":{"file_path":"b.txt","content":"x"}}' };
  }, async (ad) => {
    const prev = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: { file_path: 'a.txt' } } }] };
    const res = { role: 'tool', tool_name: 'read_file', content: 'x' };
    const r = await post(`${ad.url}/api/chat`, { model: 'qwen3:8b', tools: TOOLS, stream: false, messages: [...USER, prev, res, prev, res] });
    assert.equal(r.json.message.tool_calls[0].function.name, 'write_file');
  });
});

test('LM Studio: 도구 미지원 → json_schema 로 양식 강제', async () => {
  await withPair((body, req) => {
    assert.equal(req.url, '/v1/chat/completions');
    if (body.tools) return { status: 400, text: '{"error":"This model does not support tools"}' };
    assert.equal(body.response_format.type, 'json_schema');
    return { json: { choices: [{ message: { role: 'assistant', content: '{"action":"call_tool","tool":"read_file","arguments":{"file_path":"a.txt"}}' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } };
  }, async (ad) => {
    const r = await post(`${ad.url}/api/chat`, { model: 'some-model', messages: USER, tools: TOOLS, stream: false });
    assert.equal(r.json.message.tool_calls[0].function.name, 'read_file');
  }, { upstreamKind: 'lmstudio' });
});

test('어댑터가 더하는 시간은 아주 작음', async () => {
  await withPair(() => ({ tool_calls: [{ function: { name: 'read_file', arguments: { file_path: 'a.txt' } } }], delayMs: 200 }), async (ad) => {
    const r = await post(`${ad.url}/api/chat`, { model: 'qwen3:8b', messages: USER, tools: TOOLS, stream: false });
    assert.ok(r.json.adapter.overhead_ms < 50, `어댑터 처리 ${r.json.adapter.overhead_ms}ms`);
  });
});

test('모델 서버가 꺼져 있으면 이유를 알려 줌', async () => {
  const ad = await startAdapter('http://127.0.0.1:9');
  try {
    const r = await post(`${ad.url}/api/chat`, { model: 'x', messages: USER, tools: TOOLS, stream: false });
    assert.ok(r.status >= 500);
    assert.match(r.json.error, /ECONNREFUSED|연결/);
  } finally { await ad.close(); }
});
