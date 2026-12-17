// 모델별 기억: 기본 툴 콜링 지원 여부, 필요했던 컨텍스트, 성공/실패 횟수
// ~/.opct-tool-adapter/models.json 에 저장 → 다음에 같은 모델을 쓰면 시행착오 없이 바로 맞는 방식으로
import fs from 'node:fs';
import path from 'node:path';

export class ModelProfiles {
  constructor(file) {
    this.file = file || null;
    this.data = {};
    this.timer = null;
    if (this.file) {
      try {
        if (fs.existsSync(this.file)) this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {};
      } catch { this.data = {}; }
    }
  }

  get(model) {
    if (!this.data[model]) this.data[model] = { mode: null, numCtx: 0, ok: 0, fixed: 0, failed: 0, intentMisses: 0 };
    return this.data[model];
  }

  update(model, patch) {
    Object.assign(this.get(model), patch, { lastUsed: new Date().toISOString() });
    this.save();
  }

  bump(model, key, by = 1) {
    const p = this.get(model);
    p[key] = (p[key] || 0) + by;
    p.lastUsed = new Date().toISOString();
    this.save();
  }

  all() {
    return this.data;
  }

  save() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
      } catch { /* 기록 실패는 동작에 영향 없음 */ }
    }, 500);
    this.timer.unref?.();
  }

  /** 끌 때 아직 저장 안 된 기록을 바로 저장 */
  flush() {
    if (!this.file) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    } catch { /* 무시 */ }
  }

  /** 이 모델은 어떤 방식으로 보낼지: 'native' | 'json' */
  decideMode(model, cfg) {
    if (cfg.mode === 'json' || cfg.mode === 'native') return cfg.mode;
    const p = this.get(model);
    if (p.mode) return p.mode;
    try {
      if (cfg.jsonModels && new RegExp(cfg.jsonModels, 'i').test(model)) return 'json';
    } catch { /* 잘못된 정규식은 무시 */ }
    return 'native';
  }
}
