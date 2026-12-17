// 도구 정의 정리 · 모델에게 줄 도구 안내문 · 답 양식(JSON 스키마) 만들기
// 이 파일은 서버/통신과 무관한 순수 함수만 담는다.

const MAX_DESC_CHARS = 160;
const MAX_PARAM_DESC_CHARS = 90;

/** OpenAI / Ollama 형식의 tools 배열을 { name, description, parameters } 로 통일 */
export function normalizeTools(tools = []) {
  const out = [];
  for (const t of Array.isArray(tools) ? tools : []) {
    const fn = t?.function || t;
    if (!fn || !fn.name) continue;
    const params = fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} };
    out.push({ name: String(fn.name), description: String(fn.description || ''), parameters: params });
  }
  return out;
}

function clip(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function describeType(schema = {}) {
  if (!schema || typeof schema !== 'object') return 'any';
  if (Array.isArray(schema.enum) && schema.enum.length) {
    return `"${schema.enum.slice(0, 8).join('"|"')}"${schema.enum.length > 8 ? '|…' : ''}`;
  }
  const t = Array.isArray(schema.type) ? schema.type.join('|') : (schema.type || 'any');
  if (t === 'array' && schema.items) return `array<${describeType(schema.items)}>`;
  return t;
}

/** 도구 목록을 짧은 안내문으로 (항상 같은 입력 → 같은 글자: 모델 서버의 앞부분 재사용이 깨지지 않게) */
export function buildToolCatalogText(tools = []) {
  const lines = [];
  for (const t of tools) {
    const props = t.parameters?.properties && typeof t.parameters.properties === 'object' ? t.parameters.properties : {};
    const required = new Set(Array.isArray(t.parameters?.required) ? t.parameters.required : []);
    lines.push(`- ${t.name}: ${clip(t.description, MAX_DESC_CHARS) || '(no description)'}`);
    for (const [key, sch] of Object.entries(props)) {
      const desc = clip(sch?.description, MAX_PARAM_DESC_CHARS);
      lines.push(`    * ${key} (${describeType(sch)}, ${required.has(key) ? 'required' : 'optional'})${desc ? `: ${desc}` : ''}`);
    }
  }
  return lines.join('\n');
}

/** 시스템 안내문 뒤에 붙이는 도구 사용 규칙 (모델용이라 영어로: 대부분의 모델이 가장 잘 따름) */
export function buildToolInstructions(tools = []) {
  return [
    '',
    '[How to use tools - follow exactly]',
    'You can use the tools listed below. Every reply MUST be exactly one JSON object and nothing else.',
    '1) To use a tool: {"action":"call_tool","tool":"<tool name>","arguments":{...}}',
    '2) When the whole task is finished, or no tool is needed: {"action":"final_answer","answer":"<your answer to the user, in the user\'s language>"}',
    '- Call one tool at a time. The tool result comes back in the next message as "[Tool result]".',
    '- Tool and argument names must match the list exactly. Never leave a required argument empty.',
    '- Never invent tool results. Do not describe what you will do next - call the tool instead.',
    '',
    '[Available tools]',
    buildToolCatalogText(tools),
  ].join('\n');
}

// 양식 강제(문법 변환)에서 문제를 일으키기 쉬운 항목은 빼고 정리
const KEEP_KEYS = new Set(['type', 'properties', 'required', 'enum', 'items', 'minimum', 'maximum', 'minItems', 'maxItems']);
export function cleanSchema(sch, depth = 0) {
  if (!sch || typeof sch !== 'object' || Array.isArray(sch)) return {};
  const out = {};
  for (const [k, v] of Object.entries(sch)) {
    if (!KEEP_KEYS.has(k)) continue;
    if (k === 'properties' && v && typeof v === 'object') {
      out.properties = {};
      for (const [pk, pv] of Object.entries(v)) out.properties[pk] = depth < 4 ? cleanSchema(pv, depth + 1) : {};
    } else if (k === 'items') {
      out.items = depth < 4 ? cleanSchema(v, depth + 1) : {};
    } else {
      out[k] = v;
    }
  }
  if (Array.isArray(out.type)) out.type = out.type.find((t) => t !== 'null') || 'string';
  if (out.required && out.properties) out.required = out.required.filter((r) => r in out.properties);
  if (out.required && !out.required.length) delete out.required;
  return out;
}

/** 최종 보고 단계에서 빈 답을 막는 양식 */
export const FINAL_ANSWER_SCHEMA = Object.freeze({
  type: 'object',
  properties: { action: { type: 'string', enum: ['final_answer'] }, answer: { type: 'string', minLength: 1 } },
  required: ['action', 'answer'],
});

/**
 * 답 양식(JSON 스키마)
 *  - strict: 도구마다 정확한 인자 양식(필수 인자 포함) → 빈 인자 호출 자체가 불가능
 *  - simple: 도구 이름만 강제 (strict 를 서버가 처리하지 못할 때)
 */
export function buildActionSchema(tools = [], mode = 'strict') {
  const names = tools.map((t) => t.name);
  if (mode === 'strict' && names.length > 0 && names.length <= 60) {
    const variants = tools.map((t) => {
      const params = cleanSchema(t.parameters || {});
      return {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['call_tool'] },
          tool: { type: 'string', enum: [t.name] },
          arguments: { type: 'object', properties: params.properties || {}, ...(params.required ? { required: params.required } : {}) },
        },
        required: ['action', 'tool', 'arguments'],
      };
    });
    variants.push({
      type: 'object',
      properties: { action: { type: 'string', enum: ['final_answer'] }, answer: { type: 'string' } },
      required: ['action', 'answer'],
    });
    return { anyOf: variants };
  }
  return {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['call_tool', 'final_answer'] },
      tool: names.length ? { type: 'string', enum: names } : { type: 'string' },
      arguments: { type: 'object' },
      answer: { type: 'string' },
    },
    required: ['action'],
  };
}
