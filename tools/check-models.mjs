// 설치된 모델의 도구 호출을 실제로 점검 / 어댑터를 거치는 시간 측정
//   adapter check [--models a,b] [--direct] [--adapter http://127.0.0.1:11435] [--ollama http://127.0.0.1:11434] [--keep]
//   adapter bench --model <이름> [--n 10]
//
// 점검 과제: 임시 폴더의 secret.txt 를 읽고 확인 코드를 answer.txt 에 저장 → 파일이 실제로 만들어졌는지로 판정
// (앱 없이 이 스크립트가 직접 도구를 실행하는 작은 에이전트 역할을 함)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { postJson, openRequest } from '../src/backend/http.mjs';

function opts(argv) {
  const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    return v === undefined || v.startsWith('--') ? true : v;
  };
  return {
    adapter: String(flag('adapter') || `http://127.0.0.1:${process.env.ADAPTER_PORT || 11435}`).replace(/\/$/, ''),
    ollama: String(flag('ollama') || process.env.ADAPTER_UPSTREAM || 'http://127.0.0.1:11434').replace(/\/$/, ''),
    direct: Boolean(flag('direct')),
    keep: Boolean(flag('keep')),
    models: typeof flag('models') === 'string' ? flag('models').split(',').map((s) => s.trim()).filter(Boolean) : null,
    model: typeof flag('model') === 'string' ? flag('model') : null,
    n: Number(flag('n')) || 10,
  };
}

async function getJson(url) {
  const { status, res } = await openRequest(url, { method: 'GET' });
  let text = '';
  for await (const c of res) text += c;
  if (status !== 200) throw new Error(`HTTP ${status}`);
  return JSON.parse(text);
}

const TOOLS = [
  { type: 'function', function: { name: 'list_files', description: 'List files in the working folder.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'read_file', description: 'Read a text file in the working folder.', parameters: { type: 'object', properties: { file_path: { type: 'string', description: 'Relative file path' } }, required: ['file_path'] } } },
  { type: 'function', function: { name: 'write_file', description: 'Write a text file in the working folder.', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } } },
];

function execTool(dir, name, args) {
  const safe = (p) => {
    const full = path.resolve(dir, String(p || ''));
    if (!full.startsWith(path.resolve(dir))) throw new Error('작업 폴더 밖은 쓸 수 없습니다');
    return full;
  };
  try {
    if (name === 'list_files') return fs.readdirSync(dir).join('\n') || '(empty)';
    if (name === 'read_file') return fs.readFileSync(safe(args.file_path), 'utf8');
    if (name === 'write_file') { fs.writeFileSync(safe(args.file_path), String(args.content ?? '')); return `saved ${args.file_path}`; }
    return `unknown tool ${name}`;
  } catch (e) {
    return `error: ${e.message}`;
  }
}

async function runTask(base, model, maxSteps = 8) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-check-'));
  const code = `OK-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  fs.writeFileSync(path.join(dir, 'secret.txt'), `verification code: ${code}\n`);
  const messages = [
    { role: 'system', content: 'You are a helpful agent. Use the tools to do the task.' },
    { role: 'user', content: '작업 폴더의 secret.txt 를 읽고, 그 안의 확인 코드(OK- 로 시작)만 answer.txt 파일에 저장하세요. 끝나면 저장한 코드를 알려 주세요.' },
  ];
  const steps = [];
  let answer = '';
  const t0 = Date.now();
  for (let i = 0; i < maxSteps; i++) {
    const r = await postJson(`${base}/api/chat`, { model, messages, tools: TOOLS, stream: false }, { stream: false, totalTimeoutMs: 15 * 60_000 });
    const j = r.json;
    if (j.error) throw new Error(j.error);
    const msg = j.message || {};
    const meta = j.adapter || null;
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    steps.push({ ms: r.totalMs, mode: meta?.mode, fixes: meta?.fixes || [], overhead: meta?.overhead_ms, tool: calls[0]?.function?.name || null });
    messages.push({ role: 'assistant', content: msg.content || '', ...(calls.length ? { tool_calls: calls } : {}) });
    if (!calls.length) { answer = msg.content || ''; break; }
    for (const c of calls) {
      const out = execTool(dir, c.function?.name, c.function?.arguments || {});
      messages.push({ role: 'tool', tool_name: c.function?.name, content: out });
    }
  }
  const saved = fs.existsSync(path.join(dir, 'answer.txt')) ? fs.readFileSync(path.join(dir, 'answer.txt'), 'utf8') : '';
  return { ok: saved.includes(code), steps, answer, saved, sec: Math.round((Date.now() - t0) / 1000) };
}

export async function runCheck(argv) {
  const o = opts(argv);
  const base = o.direct ? o.ollama : o.adapter;
  let models = o.models;
  if (!models) {
    try {
      const tags = await getJson(`${base}/api/tags`);
      models = (tags.models || []).map((m) => m.name).filter((n) => !/embed/i.test(n));
    } catch (e) {
      console.log(`❌ ${base} 에 연결하지 못했습니다: ${e.message}${o.direct ? '' : ' (어댑터가 켜져 있나요? adapter start)'}`);
      return 1;
    }
  }
  console.log(`${o.direct ? '어댑터 없이 직접' : '어댑터를 거쳐'} 점검: ${models.length}개 모델 (하나씩 차례로)\n`);
  const rows = [];
  for (const model of models) {
    process.stdout.write(`▶ ${model} ... `);
    try {
      const r = await runTask(base, model);
      console.log(r.ok ? `✅ 성공 (${r.sec}초)` : `❌ 실패 (${r.sec}초)`);
      r.steps.forEach((s, i) => console.log(`    ${i + 1}단계 ${(s.ms / 1000).toFixed(1)}초 · ${s.tool ? `도구 ${s.tool}` : '답'}${s.mode ? ` · ${s.mode}` : ''}${s.overhead != null ? ` · 어댑터 ${s.overhead}ms` : ''}${s.fixes.length ? ` · 보정: ${s.fixes.join(' / ')}` : ''}`));
      if (!r.ok) console.log(`    ↳ answer.txt=${JSON.stringify(r.saved.slice(0, 40))} 답=${JSON.stringify(r.answer.slice(0, 80))}`);
      rows.push({ 모델: model, 결과: r.ok ? '✅' : '❌', 단계: r.steps.length, 초: r.sec, 도구: r.steps.map((s) => s.tool || '답').join('→') });
    } catch (e) {
      console.log(`❌ 오류: ${e.message}`);
      rows.push({ 모델: model, 결과: '❌', 단계: 0, 초: 0, 도구: String(e.message).slice(0, 60) });
    }
    if (!o.keep) await postJson(`${o.ollama}/api/generate`, { model, keep_alive: 0 }, { stream: false }).catch(() => {});
  }
  console.log('\n==== 결과 요약 ====');
  console.table(rows);
  return rows.every((r) => r.결과 === '✅') ? 0 : 2;
}

export async function runBench(argv) {
  const o = opts(argv);
  if (!o.model) { console.log('사용법: adapter bench --model <모델 이름> [--n 10]'); return 1; }
  const body = { model: o.model, messages: [{ role: 'user', content: 'Say OK.' }], stream: false, options: { num_predict: 1, temperature: 0 } };
  const measure = async (base) => {
    const times = [];
    await postJson(`${base}/api/chat`, body, { stream: false }); // 모델 불러오기
    for (let i = 0; i < o.n; i++) {
      const t = Date.now();
      await postJson(`${base}/api/chat`, body, { stream: false });
      times.push(Date.now() - t);
    }
    times.sort((a, b) => a - b);
    return { median: times[Math.floor(times.length / 2)], avg: Math.round(times.reduce((a, b) => a + b, 0) / times.length) };
  };
  console.log(`${o.model} 로 아주 짧은 요청을 ${o.n}번씩 보내 비교합니다...`);
  const direct = await measure(o.ollama);
  const via = await measure(o.adapter);
  console.log(`  직접 연결   : 가운데값 ${direct.median}ms · 평균 ${direct.avg}ms`);
  console.log(`  어댑터 경유 : 가운데값 ${via.median}ms · 평균 ${via.avg}ms`);
  console.log(`  차이        : 약 ${via.median - direct.median}ms (요청 한 번당)`);
  return 0;
}
