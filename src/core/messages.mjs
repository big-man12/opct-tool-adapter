// 대화 기록 변환
//  - normalizeMessages: OpenAI / Ollama 형식 → 내부 공통 형식
//  - toOllamaNativeMessages: 공통 형식 → Ollama /api/chat (기본 툴 콜링용)
//  - toOpenAINativeMessages: 공통 형식 → OpenAI 형식 (LM Studio 기본 툴 콜링용)
//  - toJsonModeMessages: 공통 형식 → 도구 기능이 없는 모델도 이해하는 일반 대화 (JSON 방식)
//
// 공통 형식: { role, content, images?, tool_calls?: [{id, name, arguments(object)}], tool_name?, tool_call_id? }

import { buildToolInstructions } from './tool-schema.mjs';

function parseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  }
  return {};
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    // OpenAI 의 여러 조각 형식: 글 조각만 이어 붙임 (그림은 images 로 따로)
    return content.map((p) => (typeof p === 'string' ? p : (p?.type === 'text' ? String(p.text || '') : ''))).join('');
  }
  return content == null ? '' : String(content);
}

export function normalizeMessages(messages = []) {
  const idToName = new Map();
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    const base = { role: String(m.role || 'user'), content: contentToText(m.content) };
    if (Array.isArray(m.images) && m.images.length) base.images = m.images;
    if (base.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      base.tool_calls = m.tool_calls.map((tc, i) => {
        const id = String(tc.id || `call_${out.length}_${i}`);
        const name = String(tc.function?.name || tc.name || '');
        idToName.set(id, name);
        return { id, name, arguments: parseArgs(tc.function?.arguments ?? tc.arguments) };
      });
    }
    if (base.role === 'tool') {
      if (m.tool_call_id) base.tool_call_id = String(m.tool_call_id);
      base.tool_name = String(m.tool_name || m.name || idToName.get(base.tool_call_id) || '');
    }
    out.push(base);
  }
  return out;
}

export function toOllamaNativeMessages(messages = []) {
  return messages.map((m) => {
    const o = { role: m.role, content: m.content };
    if (m.images) o.images = m.images;
    if (m.tool_calls) o.tool_calls = m.tool_calls.map((tc) => ({ function: { name: tc.name, arguments: tc.arguments } }));
    if (m.role === 'tool' && m.tool_name) o.tool_name = m.tool_name;
    return o;
  });
}

export function toOpenAINativeMessages(messages = []) {
  return messages.map((m) => {
    const o = { role: m.role, content: m.content };
    if (m.tool_calls) {
      o.tool_calls = m.tool_calls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.arguments || {}) } }));
    }
    if (m.role === 'tool') o.tool_call_id = m.tool_call_id || '';
    return o;
  });
}

/**
 * JSON 방식용: 도구 결과는 사용자 메시지로, 도구 호출은 JSON 글로 바꾸고, 첫 system 뒤에 도구 사용 규칙을 붙임.
 * 연속된 user 메시지는 합쳐서 역할이 번갈아 오게 함 (일부 모델 템플릿이 이를 요구).
 */
export function toJsonModeMessages(messages = [], tools = [], { includeToolGuide = true } = {}) {
  const guide = includeToolGuide && tools.length ? buildToolInstructions(tools) : '';
  const out = [];
  let guideAdded = false;
  const pushUser = (content, images) => {
    const last = out[out.length - 1];
    if (last && last.role === 'user' && !images && !last.images) last.content += `\n\n${content}`;
    else out.push({ role: 'user', content, ...(images ? { images } : {}) });
  };
  for (const m of messages) {
    if (m.role === 'system') {
      out.push({ role: 'system', content: `${m.content}${guide && !guideAdded ? `\n${guide}` : ''}` });
      guideAdded = guideAdded || Boolean(guide);
    } else if (m.role === 'tool') {
      pushUser(`[Tool result${m.tool_name ? ` - ${m.tool_name}` : ''}]\n${m.content}`);
    } else if (m.role === 'assistant') {
      let content = m.content;
      if (!String(content || '').trim() && m.tool_calls?.length) {
        const tc = m.tool_calls[0];
        content = JSON.stringify({ action: 'call_tool', tool: tc.name, arguments: tc.arguments || {} });
      }
      out.push({ role: 'assistant', content: String(content || '') });
    } else {
      pushUser(m.content, m.images);
    }
  }
  if (guide && !guideAdded) out.unshift({ role: 'system', content: guide.trim() });
  return out;
}

/**
 * 컨텍스트가 모자랄 때: 오래된 도구 결과를 줄인 새 대화 기록을 돌려줌 (원본은 그대로)
 *  - 마지막 도구 결과는 keepLast 자까지, 그 앞의 도구 결과는 others 자까지
 * 공통 형식과 Ollama 형식 모두에 쓸 수 있음 (role/content 만 봄)
 */
export function compactToolResults(messages = [], { keepLast = 4000, others = 400 } = {}) {
  const toolIdx = [];
  messages.forEach((m, i) => { if (m?.role === 'tool') toolIdx.push(i); });
  const lastIdx = toolIdx[toolIdx.length - 1];
  let saved = 0;
  const out = messages.map((m, i) => {
    if (m?.role !== 'tool') return m;
    const limit = i === lastIdx ? keepLast : others;
    const text = String(m.content || '');
    if (text.length <= limit) return m;
    saved += text.length - limit;
    return { ...m, content: `${text.slice(0, limit)}\n... [context limit: older tool output shortened by the adapter]` };
  });
  return { messages: out, saved };
}
