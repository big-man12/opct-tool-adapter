// 모델 답에서 JSON 을 꺼내고, 도구 호출 / 최종 답 / 양식 오류 중 무엇인지 판단

export function stripThinking(text) {
  let clean = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  if (clean.includes('</think>')) clean = clean.split('</think>').pop();
  return clean.trim();
}

function tryParse(s) {
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** 글 속의 첫 번째 JSON 객체를 최대한 안전하게 꺼냄 (```json 블록, 앞뒤 설명 글 포함 대응) */
export function extractJsonObject(text) {
  const raw = stripThinking(text);
  if (!raw) return null;
  const direct = tryParse(raw);
  if (direct) return direct;
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    const v = tryParse(fence[1].trim());
    if (v) return v;
  }
  const start = raw.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return tryParse(raw.slice(start, i + 1));
    }
  }
  return null;
}

/**
 * @param {string} text  모델 답
 * @param {{name:string}[]} tools  정리된 도구 목록
 * @returns {{kind:'tool',name:string,arguments:object}|{kind:'final',answer:string}|{kind:'invalid',reason:string,rawText:string}}
 */
export function parseActionReply(text, tools = []) {
  const names = new Set(tools.map((t) => t.name));
  const obj = extractJsonObject(text);
  if (!obj) return { kind: 'invalid', reason: 'The reply was not a JSON object.', rawText: stripThinking(text) };

  // 흔한 변형도 받아줌: {name, arguments} / {tool_call:{...}} / {function:{name, arguments}}
  const inner = obj.tool_call || obj.function_call || (typeof obj.function === 'object' ? obj.function : null);
  const toolName = String(obj.tool || obj.name || obj.tool_name || inner?.name || '').trim();
  let args = obj.arguments ?? obj.args ?? obj.parameters ?? inner?.arguments ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = {}; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};

  const action = String(obj.action || '').toLowerCase();
  if (action === 'final_answer' || (!action && !toolName && (typeof obj.answer === 'string' || typeof obj.content === 'string'))) {
    return { kind: 'final', answer: String(obj.answer ?? obj.content ?? '').trim() };
  }
  if (action === 'call_tool' || toolName) {
    if (!toolName) return { kind: 'invalid', reason: 'action is call_tool but "tool" is missing.', rawText: '' };
    if (names.size && !names.has(toolName)) return { kind: 'invalid', reason: `Unknown tool name: ${toolName}`, rawText: '' };
    return { kind: 'tool', name: toolName, arguments: args };
  }
  return { kind: 'invalid', reason: 'action must be "call_tool" or "final_answer".', rawText: '' };
}
