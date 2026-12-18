// LM Studio (OpenAI 호환 /v1/chat/completions) 백엔드
//  - JSON 방식은 response_format(json_schema) 로 양식 강제, 서버가 거부하면 양식 없이(안내문 + 관대한 파서)
import { postJson } from './http.mjs';
import { isContextLengthError, isSchemaRejected } from '../core/guards.mjs';

export function createLmStudioBackend(cfg, profiles, log = () => {}) {
  const url = `${cfg.upstream}/v1/chat/completions`;

  async function chat({ model, messages, tools = null, format = null, options = {}, signal, timeLimitMs = 0 }) {
    const prof = profiles.get(model);
    const body = {
      model,
      messages,
      stream: false,
      ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(tools && tools.length ? { tools } : {}),
      ...(format && !prof.noSchema ? { response_format: { type: 'json_schema', json_schema: { name: 'opct_action', strict: false, schema: format } } } : {}),
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await postJson(url, body, { stream: false, totalTimeoutMs: timeLimitMs || Math.max(cfg.firstTokenTimeoutMs * 4, 600_000), signal });
        const msg = r.json?.choices?.[0]?.message || {};
        const toolCalls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
          .filter((tc) => tc?.function?.name)
          .map((tc) => ({ name: String(tc.function.name), arguments: parseArgs(tc.function.arguments) }));
        const u = r.json?.usage || {};
        return {
          content: String(msg.content ?? ''),
          thinking: String(msg.reasoning_content || ''),
          toolCalls,
          stats: { prompt_eval_count: Number(u.prompt_tokens || 0), eval_count: Number(u.completion_tokens || 0) },
          upstreamMs: r.totalMs,
          firstMs: r.firstMs,
        };
      } catch (err) {
        if (body.response_format && isSchemaRejected(err)) {
          delete body.response_format;
          profiles.update(model, { noSchema: true });
          log('LM Studio 가 JSON 양식 강제를 거부 → 안내문 + 관대한 파서로 진행');
          continue;
        }
        if (isContextLengthError(err)) err.code = 'E_CONTEXT_FULL';
        throw err;
      }
    }
    throw new Error('LM Studio 재시도 한도를 넘었습니다.');
  }

  return { kind: 'lmstudio', chat };
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
  }
  return {};
}
