// 설정: 환경 변수 > 설정 파일(~/.opct-tool-adapter/config.json) > 기본값
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.3.0';

export function dataDir() {
  return process.env.ADAPTER_HOME || path.join(os.homedir(), '.opct-tool-adapter');
}

const DEFAULTS = {
  host: '127.0.0.1',
  port: 11435,
  upstream: 'http://127.0.0.1:11434', // 실제 모델 서버 (Ollama 또는 LM Studio)
  upstreamKind: 'ollama', // 'ollama' | 'lmstudio'
  mode: 'auto', // 'auto' | 'json' | 'native'  (auto: 모델별로 알아서)
  jsonModels: 'gemma3|gemma-3|gemma4|gemma-4', // 처음부터 JSON 방식으로 갈 모델 (정규식)
  maxRetries: 2, // 양식·인자 오류 때 다시 묻는 횟수
  // 컨텍스트를 자동으로 늘릴 최대값: 메모리 16GB 이하 PC 는 16k (더 늘리면 모델이 CPU 로 넘어가 크게 느려지기 쉬움)
  maxNumCtx: os.totalmem() <= 17 * 1024 ** 3 ? 16384 : 32768,
  numCtx: 0, // 0 이면 자동, 숫자면 항상 이 값
  firstTokenTimeoutMs: 180_000, // 첫 글자가 나올 때까지 최대 대기
  idleTimeoutMs: 60_000, // 글자 사이 최대 대기 (멈춤 감지)
  // 일반(비스트리밍) 응답에서 이 시간이 지나면 연결 유지용 빈칸을 보내기 시작 (Node 기본 fetch 의 5분 제한 직전)
  // 그 전에 끝나는 오류는 정상적인 오류 코드로 돌려줌
  keepaliveAfterMs: 270_000,
  // 앱이 한 요청을 기다려 주는 시간 (OPCT 는 240초로 고정). 이 안에 끝나도록 재요청을 줄이고, 넘길 것 같으면 이유를 알려 줌
  clientTimeoutMs: 235_000,
  keepaliveEveryMs: 20_000,
  logRequests: true,
};

const ENV = {
  host: 'ADAPTER_HOST',
  port: 'ADAPTER_PORT',
  upstream: 'ADAPTER_UPSTREAM',
  upstreamKind: 'ADAPTER_UPSTREAM_KIND',
  mode: 'ADAPTER_MODE',
  jsonModels: 'ADAPTER_JSON_MODELS',
  maxRetries: 'ADAPTER_MAX_RETRIES',
  maxNumCtx: 'ADAPTER_MAX_CTX',
  numCtx: 'ADAPTER_NUM_CTX',
  firstTokenTimeoutMs: 'ADAPTER_FIRST_TOKEN_TIMEOUT_MS',
  idleTimeoutMs: 'ADAPTER_IDLE_TIMEOUT_MS',
  keepaliveAfterMs: 'ADAPTER_KEEPALIVE_AFTER_MS',
  clientTimeoutMs: 'ADAPTER_CLIENT_TIMEOUT_MS',
  keepaliveEveryMs: 'ADAPTER_KEEPALIVE_EVERY_MS',
  logRequests: 'ADAPTER_LOG',
};

export function loadConfig(overrides = {}) {
  let fileCfg = {};
  const file = path.join(dataDir(), 'config.json');
  try {
    if (fs.existsSync(file)) fileCfg = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (e) {
    console.error(`[설정] ${file} 을 읽지 못해 기본값을 씁니다: ${e.message}`);
  }
  const cfg = { ...DEFAULTS, ...fileCfg };
  for (const [key, envName] of Object.entries(ENV)) {
    const v = process.env[envName];
    if (v === undefined || v === '') continue;
    cfg[key] = typeof DEFAULTS[key] === 'number' ? Number(v) : (typeof DEFAULTS[key] === 'boolean' ? !/^(0|false|off)$/i.test(v) : v);
  }
  Object.assign(cfg, overrides);
  cfg.upstream = String(cfg.upstream).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(cfg.upstream)) cfg.upstream = `http://${cfg.upstream}`;
  return cfg;
}
