// 모델 서버와의 통신
//  - Node 기본 fetch 의 "첫 응답 5분 제한"이 없는 node:http 사용
//  - 스트리밍 응답에 멈춤 감지(첫 글자 대기 / 글자 사이 대기)
import http from 'node:http';
import https from 'node:https';

const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 16 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 16 }),
};

export class UpstreamError extends Error {
  constructor(message, { status = 0, bodyText = '', code = '' } = {}) {
    super(message);
    this.status = status;
    this.bodyText = bodyText;
    this.code = code;
  }
}

function friendlyNetError(err, url) {
  const code = err?.code || '';
  if (code === 'ECONNREFUSED') return new UpstreamError(`모델 서버에 연결할 수 없습니다 (ECONNREFUSED) — Ollama/LM Studio 가 켜져 있는지 확인하세요: ${url}`, { code });
  if (/^(ECONNRESET|EPIPE|ERR_STREAM_PREMATURE_CLOSE)$/.test(code)) return new UpstreamError(`모델 서버가 응답 중 연결을 끊었습니다 (${code}) — 메모리 부족으로 모델이 멈췄을 수 있습니다: ${url}`, { code });
  return new UpstreamError(`모델 서버 통신 오류 (${code || err?.message || 'unknown'}): ${url}`, { code: code || 'EUPSTREAM' });
}

/**
 * 요청을 보내고 응답(상태, 헤더, 본문 스트림)을 돌려줌. 본문은 호출한 쪽이 읽음.
 * @returns {Promise<{status:number, headers:object, res:http.IncomingMessage}>}
 */
export function openRequest(url, { method = 'GET', headers = {}, body = null, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method, headers, agent: agents[u.protocol] }, (res) => {
      resolve({ status: res.statusCode || 0, headers: res.headers, res });
    });
    req.on('error', (err) => reject(err?.name === 'AbortError' ? err : friendlyNetError(err, url)));
    if (signal) {
      if (signal.aborted) { req.destroy(new DOMException('aborted', 'AbortError')); return; }
      signal.addEventListener('abort', () => req.destroy(new DOMException('aborted', 'AbortError')), { once: true });
    }
    if (body) req.write(body);
    req.end();
  });
}

async function readAll(res) {
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * JSON 을 보내고, 응답을 다 읽어서 돌려줌.
 * stream=true 이면 NDJSON 줄마다 onLine(obj) 를 부르고, 첫 글자/글자 사이 대기 시간으로 멈춤을 감지.
 */
export async function postJson(url, payload, {
  stream = false,
  onLine = null,
  firstTokenTimeoutMs = 180_000,
  idleTimeoutMs = 60_000,
  totalTimeoutMs = 30 * 60_000,
  signal = null,
} = {}) {
  const body = JSON.stringify(payload);
  const ctrl = new AbortController();
  let stopReason = '';
  const stop = (why) => { if (!stopReason) stopReason = why; ctrl.abort(); };
  const onParent = () => stop('client');
  if (signal) signal.addEventListener('abort', onParent, { once: true });
  const started = Date.now();
  let firstAt = 0;
  const totalTimer = setTimeout(() => stop('total'), totalTimeoutMs);
  let watch = setTimeout(() => stop('first'), stream ? firstTokenTimeoutMs : totalTimeoutMs);
  const tick = () => {
    if (!firstAt) firstAt = Date.now();
    clearTimeout(watch);
    watch = setTimeout(() => stop('idle'), idleTimeoutMs);
  };
  try {
    const { status, res } = await openRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      body,
      signal: ctrl.signal,
    });
    if (status < 200 || status >= 300) {
      const text = await readAll(res).catch(() => '');
      throw new UpstreamError(`HTTP ${status} ${text.slice(0, 300)}`.trim(), { status, bodyText: text });
    }
    if (!stream) {
      const text = await readAll(res);
      tick();
      let json;
      try { json = JSON.parse(text); } catch { throw new UpstreamError(`모델 서버 응답이 JSON 이 아닙니다: ${text.slice(0, 200)}`, { status }); }
      return { json, firstMs: firstAt - started, totalMs: Date.now() - started };
    }
    let buf = '';
    for await (const chunk of res) {
      tick();
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) handleLine(line, onLine);
      }
    }
    if (buf.trim()) handleLine(buf.trim(), onLine);
    return { firstMs: firstAt ? firstAt - started : null, totalMs: Date.now() - started };
  } catch (err) {
    if (stopReason === 'first') throw new UpstreamError(`모델이 ${Math.round(firstTokenTimeoutMs / 1000)}초 동안 첫 글자를 내지 못했습니다 (멈춤 감지 · 불러오기/질문 읽기 단계)`, { code: 'E_FIRST_TOKEN_TIMEOUT' });
    if (stopReason === 'idle') throw new UpstreamError(`모델이 답을 쓰다가 ${Math.round(idleTimeoutMs / 1000)}초 동안 멈췄습니다 (멈춤 감지)`, { code: 'E_IDLE_TIMEOUT' });
    if (stopReason === 'total') throw new UpstreamError('모델 응답 전체 시간 한도를 넘었습니다', { code: 'ETIMEDOUT' });
    if (stopReason === 'client') throw new UpstreamError('앱이 요청을 취소했습니다', { code: 'E_CLIENT_ABORT' });
    if (err instanceof UpstreamError) throw err;
    if (/^(ECONNRESET|EPIPE|ERR_STREAM_PREMATURE_CLOSE)$/.test(err?.code || '')) throw friendlyNetError(err, url);
    throw err;
  } finally {
    clearTimeout(totalTimer);
    clearTimeout(watch);
    if (signal) signal.removeEventListener('abort', onParent);
  }
}

function handleLine(line, onLine) {
  let obj;
  try { obj = JSON.parse(line); } catch { return; }
  if (obj && obj.error) throw new UpstreamError(`모델 서버 오류: ${obj.error}`, { status: 400, bodyText: String(obj.error) });
  if (onLine) onLine(obj);
}
