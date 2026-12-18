// 도구가 있는 대화 한 번을 처리하는 핵심 흐름
//
//   1) 모델별 방식 결정 (기본 툴 콜링 / JSON 방식)
//   2) 기본 방식: 그대로 보내 보고 → 미지원이면 JSON 방식으로 / 본문 속 도구 호출 살리기 /
//      인자 오류·"말로만 진행"·같은 호출 반복이면 JSON 방식으로 다시
//   3) JSON 방식: 도구별 정밀 양식 강제 → 답 해석 → 인자 검사 → 틀리면 이유를 알려 다시 (maxRetries 번)
//
// 결과는 항상 "표준 도구 호출" 또는 "최종 답" 하나 → 앱은 툴 콜링을 완벽히 지원하는 모델과 대화하는 것처럼 보임

import { buildActionSchema } from './core/tool-schema.mjs';
import { parseActionReply, stripThinking } from './core/parse.mjs';
import { validateToolArgs } from './core/validate.mjs';
import { toJsonModeMessages, toOllamaNativeMessages, toOpenAINativeMessages, compactToolResults } from './core/messages.mjs';
import { payloadChars } from './backend/ollama.mjs';
import { UpstreamError } from './backend/http.mjs';
import { looksLikeUnfinishedIntent, countRecentSameCalls, isToolUnsupportedError, isSchemaRejected } from './core/guards.mjs';

function newCallId() {
  return `call_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function addStats(total, s = {}) {
  for (const k of ['total_duration', 'load_duration', 'prompt_eval_count', 'prompt_eval_duration', 'eval_count', 'eval_duration']) {
    total[k] = (total[k] || 0) + Number(s[k] || 0);
  }
}

function nativeToolsFor(tools) {
  return tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

/**
 * @param {object} p
 * @param {object} p.cfg, p.profiles, p.backend
 * @param {string} p.model
 * @param {object[]} p.messages  공통 형식 대화 기록 (core/messages.normalizeMessages)
 * @param {object[]} p.tools     정리된 도구 (core/tool-schema.normalizeTools)
 * @returns {Promise<{content:string, toolCalls:{id,name,arguments}[], stats:object, info:object}>}
 */
export async function runToolChat(params) {
  const { backend, model, tools, options = {}, log = () => {} } = params;
  let { messages } = params;
  // 보내기 전: 모델별 컨텍스트 계획 → 한도를 넘을 것 같으면 오래된 도구 결과를 미리 줄임
  if (backend.planContext) {
    const extraForGuide = 2500; // 도구 안내문·양식 몫
    let plan = await backend.planContext(model, payloadChars(messages, tools) + extraForGuide, options);
    for (const level of [{ keepLast: 4000, others: 400 }, { keepLast: 1500, others: 150 }]) {
      if (!plan.overflow) break;
      const c = compactToolResults(messages, level);
      if (!c.saved) break;
      messages = c.messages;
      log(`${model}: 질문 약 ${plan.estTokens.toLocaleString()} 토큰이 한도 ${plan.cap.toLocaleString()} 를 넘어 오래된 도구 결과를 줄임 (${Math.round(c.saved / 1000)}천자)`);
      plan = await backend.planContext(model, payloadChars(messages, tools) + extraForGuide, options);
    }
  }
  try {
    return await runOnce({ ...params, messages });
  } catch (err) {
    // 늘릴 수 있는 만큼 늘려도 모자람 (또는 LM Studio 처럼 요청마다 늘릴 수 없는 서버) → 줄여서 한 번 더
    if (err?.code !== 'E_CONTEXT_FULL') throw err;
    const c = compactToolResults(messages, { keepLast: 1500, others: 150 });
    if (!c.saved) throw err;
    log(`${model}: 컨텍스트 한도에서도 모자라 오래된 도구 결과를 줄이고 다시 요청 (${Math.round(c.saved / 1000)}천자)`);
    const r = await runOnce({ ...params, messages: c.messages });
    r.info.fixes.unshift('컨텍스트 부족 → 오래된 도구 결과 압축');
    return r;
  }
}

async function runOnce({ cfg, profiles, backend, model, messages, tools, options = {}, think, keepAlive, signal, deadline = 0, log = () => {} }) {
  const info = { mode: profiles.decideMode(model, cfg), calls: 0, retries: 0, fixes: [], upstreamMs: 0 };
  const stats = {};
  // 시간 예산: 앱이 기다려 주는 시간(OPCT 240초) 안에 답을 돌려주도록
  const remaining = () => (deadline ? deadline - Date.now() - 1500 : Infinity);
  let lastCallMs = 0;
  const canRetry = () => remaining() > lastCallMs * 1.2 + 3000;
  const call = async (args) => {
    const rem = remaining();
    if (rem < 3000) {
      const per = lastCallMs ? ` (모델 한 번 응답 약 ${Math.round(lastCallMs / 1000)}초)` : '';
      throw new UpstreamError(`${model}: 앱이 기다려 주는 시간이 거의 다 되어 모델에게 더 묻지 못했습니다${per}. 더 빠른 모델이나 더 짧은 작업으로 나눠 보세요.`, { status: 504, code: 'E_BUDGET' });
    }
    info.calls += 1;
    const r = await backend.chat({ model, options, keepAlive, signal, ...(Number.isFinite(rem) ? { timeLimitMs: rem } : {}), ...args });
    lastCallMs = r.upstreamMs || 0;
    info.upstreamMs += r.upstreamMs || 0;
    addStats(stats, r.stats);
    return r;
  };
  const outOfTime = (fallbackText, fallbackCalls = []) => {
    info.fixes.push(`시간 부족 → 더 묻지 않고 지금 결과로 (모델 한 번 ${Math.round(lastCallMs / 1000)}초)`);
    log(`${model}: 앱이 기다려 주는 시간 안에 다시 물을 수 없어 지금까지의 결과를 돌려줌`);
    return done(fallbackText, fallbackCalls);
  };
  const done = (content, toolCalls = []) => {
    if (toolCalls.length) profiles.bump(model, info.fixes.length ? 'fixed' : 'ok');
    return { content, toolCalls, stats, info };
  };

  let feedback = null; // JSON 방식으로 넘어갈 때 모델에게 줄 안내
  let excluded = null; // 반복 끊기용으로 잠시 뺄 도구 이름

  // ── 기본 툴 콜링 방식 ────────────────────────────────────────────────
  if (info.mode === 'native') {
    let r = null;
    try {
      const nativeMessages = backend.kind === 'lmstudio' ? toOpenAINativeMessages(messages) : toOllamaNativeMessages(messages);
      r = await call({ messages: nativeMessages, tools: nativeToolsFor(tools), think });
    } catch (err) {
      if (!isToolUnsupportedError(err)) throw err;
      profiles.update(model, { mode: 'json' });
      info.fixes.push('기본 툴 콜링 미지원 → JSON 방식');
      log(`${model}: 기본 툴 콜링 미지원 → 이후 JSON 방식으로 기억`);
    }
    if (r) {
      let calls = r.toolCalls;
      if (!calls.length) {
        const rec = parseActionReply(r.content, tools);
        if (rec.kind === 'tool') {
          calls = [{ name: rec.name, arguments: rec.arguments }];
          info.fixes.push('본문 속 도구 호출 인식');
        } else if (rec.kind === 'final' && rec.answer && /"action"\s*:\s*"final_answer"/.test(r.content)) {
          // 기본 방식인데도 {"action":"final_answer",...} 양식으로 답한 경우: 답 글만 꺼내서 돌려줌
          info.fixes.push('JSON 양식 답에서 글만 꺼냄');
          return done(rec.answer, []);
        }
      }
      if (calls.length) {
        const out = [];
        let bad = null;
        for (const c of calls) {
          const def = tools.find((t) => t.name === c.name);
          if (!def) { bad = `Unknown tool name: ${c.name}`; break; }
          const v = validateToolArgs(def, c.arguments);
          if (!v.ok) { bad = v.reason; break; }
          out.push({ id: newCallId(), name: c.name, arguments: v.args });
        }
        if (!bad && countRecentSameCalls(messages, out[0]) >= 2 && !canRetry()) {
          return outOfTime('', out); // 다시 물을 시간이 없으면 반복이라도 그대로 돌려줌
        }
        if (bad && !canRetry()) {
          return outOfTime(r.content || `(모델이 올바른 도구 호출을 만들지 못했습니다: ${bad})`);
        }
        if (!bad && countRecentSameCalls(messages, out[0]) >= 2) {
          excluded = tools.length > 1 ? out[0].name : null; // 도구가 하나뿐이면 빼지 않고 안내만
          feedback = `You already called ${out[0].name} with exactly the same arguments several times in a row and received the result. Use that result and move on to the next step of the task.`;
          info.fixes.push(`같은 호출 반복 → ${excluded ? `${excluded} 잠시 제외` : '다음 단계 안내'}`);
        } else if (!bad) {
          return done(r.content && !r.toolCalls.length ? '' : r.content, out);
        } else {
          feedback = `${bad}. Call the tool again with correct arguments.`;
          info.fixes.push('인자 오류 → JSON 방식으로 다시');
        }
      } else if (looksLikeUnfinishedIntent(stripThinking(r.content)) && !canRetry()) {
        return outOfTime(r.content);
      } else if (looksLikeUnfinishedIntent(stripThinking(r.content))) {
        profiles.bump(model, 'intentMisses');
        if (profiles.get(model).intentMisses >= 2) profiles.update(model, { mode: 'json' });
        feedback = 'Do not describe what you are going to do. Call the needed tool right now. Only give a final answer when the whole task is finished.';
        info.fixes.push('말로만 진행 → JSON 방식으로 다시');
      } else {
        return done(r.content, []);
      }
    }
    info.mode = 'json';
  }

  // ── JSON 방식 (공통 처리기) ───────────────────────────────────────────
  const useTools = excluded ? tools.filter((t) => t.name !== excluded) : tools;
  const prof = profiles.get(model);
  let schemaMode = prof.schemaMode || 'strict';
  const base = toJsonModeMessages(messages, useTools.length ? useTools : tools);
  const extra = [];
  if (feedback) extra.push({ role: 'user', content: `[Note] ${feedback}` });
  let lastText = '';

  for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
    if (attempt > 0 && !canRetry()) {
      info.fixes.push('시간 부족 → 양식 재요청 중단');
      break;
    }
    const msgs = mergeTail(base, extra);
    let r;
    for (;;) {
      const format = schemaMode === 'none' ? null : buildActionSchema(useTools, schemaMode);
      try {
        r = await call({ messages: msgs, format, think: false });
        break;
      } catch (err) {
        if (format && isSchemaRejected(err)) {
          schemaMode = schemaMode === 'strict' ? 'simple' : 'none';
          profiles.update(model, { schemaMode });
          log(`${model}: 서버가 양식 강제를 거부 → ${schemaMode === 'simple' ? '간단한 양식' : '양식 없이'} + 인자 검사로 진행`);
          continue;
        }
        if (err?.status === 400 && /think/i.test(`${err.bodyText || ''}`)) {
          // think:false 자체를 거부하는 서버
          r = await call({ messages: msgs, format });
          break;
        }
        throw err;
      }
    }
    lastText = stripThinking(r.content);
    let parsed = parseActionReply(lastText, useTools);
    if (parsed.kind === 'tool') {
      const def = useTools.find((t) => t.name === parsed.name);
      const v = validateToolArgs(def, parsed.arguments);
      if (v.ok) return done('', [{ id: newCallId(), name: parsed.name, arguments: v.args }]);
      parsed = { kind: 'invalid', reason: v.reason };
    }
    if (parsed.kind === 'final') {
      if (attempt < cfg.maxRetries && looksLikeUnfinishedIntent(parsed.answer) && useTools.length) {
        parsed = { kind: 'invalid', reason: 'Do not describe what you are going to do - call the needed tool now with {"action":"call_tool",...}. Use final_answer only when the task is finished.' };
      } else {
        return done(parsed.answer, []);
      }
    }
    info.retries += 1;
    info.fixes.push(`양식 오류 재요청: ${parsed.reason.slice(0, 80)}`);
    extra.push(
      { role: 'assistant', content: lastText || '(empty)' },
      { role: 'user', content: `[Format error] ${parsed.reason} Reply with exactly one JSON object: {"action":"call_tool","tool":"...","arguments":{...}} or {"action":"final_answer","answer":"..."}` },
    );
  }
  // 끝까지 양식을 못 맞추면 받은 글을 그대로 답으로 (도구 호출 JSON 이면 빈 답 대신 그 글)
  info.fixes.push('양식 맞추기 실패 → 글 그대로 전달');
  profiles.bump(model, 'failed');
  return done(lastText, []);
}

/** 기본 대화 뒤에 추가 안내를 붙이되, user 가 연달아 오면 합침 */
function mergeTail(base, extra) {
  const out = base.map((m) => ({ ...m }));
  for (const m of extra) {
    const last = out[out.length - 1];
    if (last && last.role === m.role && m.role === 'user' && !last.images) last.content += `\n\n${m.content}`;
    else out.push({ ...m });
  }
  return out;
}
