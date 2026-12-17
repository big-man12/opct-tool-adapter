// 원래(수정하지 않은) OPCT 앱의 로컬 에이전트를 어댑터에 붙여 보는 연동 시험
// OPCT 가 설치된 컴퓨터에서만 실행: OPCT_APP_DIR=/Applications/OPCT.app/Contents/Resources/app node --test test/integration-opct.test.mjs
// (OPCT 코드는 이 저장소에 포함하지 않고, 설치된 앱에서 불러오기만 함)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { createAdapterServer } from '../src/server.mjs';

const appDir = process.env.OPCT_APP_DIR;
const agentFile = appDir ? path.join(appDir, 'lib', 'local-agent.mjs') : '';

test('원래 OPCT + 어댑터: 툴 콜링이 없는 모델(gemma3)도 도구를 실행해 작업을 끝냄', { skip: !appDir || !fs.existsSync(agentFile) ? 'OPCT_APP_DIR 이 없어 건너뜀' : false }, async () => {
  // 가짜 Ollama: gemma3 처럼 tools 를 주면 400, JSON 양식으로 주면 답함
  const seen = [];
  const fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ path: req.url, tools: Boolean(body.tools), format: Boolean(body.format), stream: body.stream });
      if (req.url !== '/api/chat') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"models":[]}'); return; }
      if (body.tools) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end('{"error":"registry.ollama.ai/library/gemma3:12b does not support tools"}'); return; }
      const last = String(body.messages.at(-1)?.content || '');
      const content = last.includes('[Tool result')
        ? '{"action":"final_answer","answer":"hello.txt 내용은 안녕하세요 입니다."}'
        : '{"action":"call_tool","tool":"workspace_read_file","arguments":{"file_path":"hello.txt"}}';
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ message: { role: 'assistant', content }, done: false })}\n`);
        res.end(`${JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, eval_count: 20 })}\n`);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: { role: 'assistant', content }, done: true }));
      }
    });
  });
  await new Promise((ok) => fake.listen(0, '127.0.0.1', ok));
  const { server } = createAdapterServer({ upstream: `http://127.0.0.1:${fake.address().port}`, profilesFile: null, logRequests: false });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'opct-int-'));
  fs.writeFileSync(path.join(ws, 'hello.txt'), '안녕하세요');
  const logs = [];
  try {
    const { runLocalAgent } = await import(pathToFileURL(agentFile).href);
    const res = await runLocalAgent({
      modelId: 'ollama:gemma3:12b',
      prompt: 'hello.txt 를 읽고 내용을 알려 줘',
      allowFiles: true,
      workspace: ws,
      allowComfy: false,
      ollamaBaseUrl: `http://127.0.0.1:${server.address().port}`, // ← OPCT 에는 이 주소 하나만 바꿔 줌
      onProgress: (m) => logs.push(m),
    });
    assert.ok(res.toolCallsCount >= 1, `도구 실행 횟수: ${res.toolCallsCount}`);
    assert.ok(res.usedTools.includes('workspace_read_file'));
    assert.match(res.out, /안녕하세요/);
    assert.ok(!logs.some((l) => l.includes('텍스트 모드로 전환')), 'OPCT 가 도구를 버리는 일이 없어야 함');
    assert.ok(seen.some((s) => s.format), '어댑터가 JSON 양식으로 모델을 부름');
  } finally {
    server.closeAllConnections?.(); server.close();
    fake.closeAllConnections?.(); fake.close();
  }
});
