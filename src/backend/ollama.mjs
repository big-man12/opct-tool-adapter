// Ollama /api/chat 백엔드
//  - 항상 스트리밍으로 받아서 모음 (긴 응답도 끊기지 않게, 멈춤 감지 가능)
//  - "컨텍스트 부족" 오류면 num_ctx 를 늘려 다시 요청하고 모델별로 기억
//  - think 옵션을 거부하는 모델이면 빼고 다시 요청
import { postJson } from './http.mjs';
import { isContextLengthError, isThinkRejected } from '../core/guards.mjs';

/** 요청 글자 수로 필요한 컨텍스트를 어림 (한글·JSON 은 대략 2.5자 ≈ 1토큰) + 답 쓸 자리 */
export function estimateNeededCtx(payloadChars, current, maxCtx) {
  const est = Math.ceil((Number(payloadChars) || 0) / 2.5 * 1.2) + 2048;
  let want = Math.max(est, 16384, current ? current * 2 : 0);
  want = Math.ceil(want / 4096) * 4096;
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

  async function chat({ model, messages, tools = null, format = null, options = {}, think, keepAlive, signal }) {
    const prof = profiles.get(model);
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
    const ctx = cfg.numCtx || prof.numCtx || 0;
    if (ctx && !body.options.num_ctx) body.options.num_ctx = ctx;

    for (let attempt = 0; attempt < 6; attempt++) {
      let content = '';
      let thinking = '';
      const toolCalls = [];
      let last = null;
      try {
        const r = await postJson(url, body, {
          stream: true,
          firstTokenTimeoutMs: cfg.firstTokenTimeoutMs,
          idleTimeoutMs: cfg.idleTimeoutMs,
          signal,
          onLine: (o) => {
            const m = o.message || {};
            if (typeof m.content === 'string') content += m.content;
            if (typeof m.thinking === 'string') thinking += m.thinking;
            if (Array.isArray(m.tool_calls)) toolCalls.push(...m.tool_calls);
            last = o;
          },
        });
        return {
          content,
          thinking,
          toolCalls: toolCalls
            .filter((tc) => tc && (tc.function?.name || tc.name))
            .map((tc) => ({ name: String(tc.function?.name || tc.name), arguments: parseArgs(tc.function?.arguments ?? tc.arguments) })),
          stats: toStats(last),
          upstreamMs: r.totalMs,
          firstMs: r.firstMs,
        };
      } catch (err) {
        if (isThinkRejected(err) && 'think' in body) {
          delete body.think;
          continue;
        }
        if (isContextLengthError(err) && !cfg.numCtx) {
          const cur = Number(body.options.num_ctx) || 0;
          const next = estimateNeededCtx(JSON.stringify(body).length, cur, cfg.maxNumCtx);
          if (next > cur) {
            body.options.num_ctx = next;
            profiles.update(model, { numCtx: next });
            log(`컨텍스트 부족 → num_ctx ${next.toLocaleString()} 로 늘려 다시 요청 (메모리를 더 씀)`);
            continue;
          }
          err.code = 'E_CONTEXT_FULL';
        }
        throw err;
      }
    }
    throw new Error('Ollama 재시도 한도를 넘었습니다.');
  }

  return { kind: 'ollama', chat };
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
  }
  return {};
}
