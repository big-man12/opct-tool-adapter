// 모델의 흔한 실수를 알아채는 검사들

/**
 * 도구를 부르지 않고 "이제 ~하겠습니다 / I'll ..." 처럼 다음 행동을 말로만 설명한 답인지
 * (이런 답을 최종 답으로 돌려주면 앱 쪽 작업이 중간에 끝나 버림)
 */
export function looksLikeUnfinishedIntent(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (t.length > 600) return false;
  const intent = /(하겠습니다|하겠어요|할게요|할께요|해\s?볼게요|해\s?보겠습니다|진행하겠|시작하겠|읽겠|읽어\s?보겠|확인하겠|저장하겠|추출하겠|작성하겠|열겠|이동하겠|하려고\s?합니다|\bI will\b|\bI'll\b|\blet me\b|\bI am going to\b|\bI'm going to\b|\bnext,? I\b|\bnow,? I\b|します。?\s*$|しましょう)/i;
  const done = /(완료(했|되었|됨|하였|입니다)|저장했습니다|저장하였습니다|저장했어요|마쳤습니다|끝났습니다|have (saved|completed|written|finished)|\bdone\.?\s*$)/i;
  return intent.test(t) && !done.test(t);
}

/**
 * 대화 끝에서부터, 같은 도구·같은 인자 호출이 연달아 몇 번 있었는지 셈
 * (새 호출 call 과 같은 것이 직전에 n 번 연달아 있었다면 n 을 돌려줌)
 */
export function countRecentSameCalls(messages = [], call) {
  if (!call) return 0;
  const sig = `${call.name}:${JSON.stringify(call.arguments || {})}`;
  let n = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    const tc = m.tool_calls?.[0];
    if (!tc) break;
    if (`${tc.name}:${JSON.stringify(tc.arguments || {})}` !== sig) break;
    n += 1;
  }
  return n;
}

export function isToolUnsupportedError(err) {
  if (!err || err.status !== 400) return false;
  const low = `${err.bodyText || ''} ${err.message || ''}`.toLowerCase();
  return /does not support tools|tools? (are|is) not supported|not support(ed)? (tools|function)|tool calling/.test(low);
}

export function isContextLengthError(err) {
  const low = `${err?.bodyText || ''} ${err?.message || ''}`.toLowerCase();
  return /longer than the context|context length|context window|exceeds? (the )?(maximum )?context|n_ctx|too many tokens/.test(low);
}

export function isSchemaRejected(err) {
  return (err?.status === 400 || err?.status === 500)
    && /format|schema|grammar|json_schema|response_format|anyof/i.test(`${err?.bodyText || ''} ${err?.message || ''}`);
}

export function isThinkRejected(err) {
  return err?.status === 400 && /think/i.test(`${err?.bodyText || ''} ${err?.message || ''}`);
}
