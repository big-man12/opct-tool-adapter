// 실행 전 인자 검사: 필수 인자 누락·빈 값, 숫자/참거짓 타입, 선택지(enum)
// 문자열로 온 숫자("100")처럼 고칠 수 있는 것은 고쳐서 돌려줌

/**
 * @param {{name:string, parameters:object}} tool
 * @param {object} args
 * @returns {{ok:true,args:object}|{ok:false,reason:string}}
 */
export function validateToolArgs(tool, args = {}) {
  if (!tool) return { ok: true, args };
  const params = tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : {};
  const props = params.properties && typeof params.properties === 'object' ? params.properties : {};
  const required = Array.isArray(params.required) ? params.required : [];
  const fixed = { ...(args && typeof args === 'object' && !Array.isArray(args) ? args : {}) };
  const problems = [];

  for (const key of required) {
    const v = fixed[key];
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) problems.push(`required argument "${key}" is empty`);
  }
  for (const [key, v] of Object.entries(fixed)) {
    const sch = props[key];
    if (!sch || v === undefined || v === null) continue;
    const t = Array.isArray(sch.type) ? sch.type.find((x) => x !== 'null') : sch.type;
    if ((t === 'number' || t === 'integer') && typeof v === 'string' && v.trim() && !Number.isNaN(Number(v))) fixed[key] = Number(v);
    else if (t === 'boolean' && typeof v === 'string' && /^(true|false)$/i.test(v)) fixed[key] = v.toLowerCase() === 'true';
    else if (t === 'string' && (typeof v === 'number' || typeof v === 'boolean')) fixed[key] = String(v);
    else if ((t === 'number' || t === 'integer') && typeof v !== 'number') problems.push(`argument "${key}" must be a number`);
    if (Array.isArray(sch.enum) && sch.enum.length && !sch.enum.includes(fixed[key])) {
      problems.push(`argument "${key}" must be one of ${sch.enum.map((e) => JSON.stringify(e)).join(', ')}`);
    }
  }
  if (problems.length) {
    const allowed = Object.keys(props).map((k) => `${k}(${required.includes(k) ? 'required' : 'optional'})`).join(', ');
    return { ok: false, reason: `Invalid arguments for ${tool.name}: ${problems.join('; ')}. Allowed arguments: ${allowed || 'none'}` };
  }
  return { ok: true, args: fixed };
}
