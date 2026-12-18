// 자동 시작 등록 / OPCT 연결 설정 / 진단 (macOS · Windows · Linux)
//   install   : 로그인할 때 어댑터가 자동으로 켜지게 등록 (꺼지면 다시 켜짐)
//               + OPCT 가 어댑터를 거치도록 AIHQ_OLLAMA_URL 등록
//               이미 켜져 있으면 끄고 새 코드로 다시 켬 (업데이트할 때 그대로 다시 실행하면 됨)
//   uninstall : 위 설정을 되돌림 (OPCT 는 다시 Ollama 에 직접 연결)
//   doctor    : 어댑터·모델 서버·OPCT 연결 상태를 점검하고 해결 방법을 알려 줌
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dataDir, loadConfig, VERSION } from './config.mjs';

const LABEL = 'com.opct-tool-adapter';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'adapter.mjs');
const OPCT_ENV = 'AIHQ_OLLAMA_URL';
const WIN_TITLE = 'opct-tool-adapter';

function run(cmd, args, { quiet = false } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
  if (!quiet && r.status !== 0) {
    const msg = (r.stderr || r.stdout || '').trim();
    if (msg) console.log(`   (${cmd} ${args.join(' ')} → ${msg.split('\n')[0]})`);
  }
  return { ok: r.status === 0, out: String(r.stdout || '').trim() };
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function isUp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/adapter/status`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

async function askShutdown(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/adapter/shutdown`, { method: 'POST', signal: AbortSignal.timeout(1500) });
  } catch { /* 꺼져 있으면 무시 */ }
}

function winStartupDir() {
  return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

export async function install({ port = 11435, linkOpct = true } = {}) {
  const node = process.execPath;
  const url = `http://127.0.0.1:${port}`;
  const logDir = path.join(dataDir(), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  console.log(`▶ opct-tool-adapter ${VERSION}`);
  console.log(`▶ 어댑터 위치: ${ROOT}`);
  console.log(`▶ 사용할 Node: ${node}`);

  if (process.platform === 'darwin') {
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
    const args = [node, BIN, 'start', ...(linkOpct ? ['--link-opct'] : [])];
    fs.mkdirSync(path.dirname(plist), { recursive: true });
    fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>${args.map((a) => `<string>${xmlEscape(a)}</string>`).join('')}</array>
  <key>EnvironmentVariables</key><dict><key>ADAPTER_PORT</key><string>${port}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(path.join(logDir, 'adapter.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(path.join(logDir, 'adapter.err.log'))}</string>
</dict>
</plist>
`);
    const uid = String(process.getuid());
    run('launchctl', ['bootout', `gui/${uid}`, plist], { quiet: true }); // 이미 있으면 내려서 새 코드로
    await sleep(500);
    if (!run('launchctl', ['bootstrap', `gui/${uid}`, plist]).ok) run('launchctl', ['load', '-w', plist]);
    console.log(`✅ 자동 시작 등록 (꺼지면 다시 켜짐): ${plist}`);
    if (linkOpct) {
      run('launchctl', ['setenv', OPCT_ENV, url]);
      console.log(`✅ OPCT 연결: ${OPCT_ENV}=${url} (로그인할 때마다 어댑터가 다시 등록)`);
    }
  } else if (process.platform === 'win32') {
    // 꺼져도 3초 뒤 다시 켜는 실행 파일 (창 제목 opct-tool-adapter, 최소화)
    const loopFile = path.join(dataDir(), 'adapter-loop.cmd');
    fs.writeFileSync(loopFile, [
      '@echo off',
      `title ${WIN_TITLE}`,
      `set ADAPTER_PORT=${port}`,
      ':loop',
      `"${node}" "${BIN}" start >> "${path.join(logDir, 'adapter.log')}" 2>&1`,
      'timeout /t 3 /nobreak >nul',
      'goto loop',
      '',
    ].join('\r\n'));
    const startup = winStartupDir();
    fs.mkdirSync(startup, { recursive: true });
    const cmdFile = path.join(startup, 'opct-tool-adapter.cmd');
    fs.writeFileSync(cmdFile, ['@echo off', `start "${WIN_TITLE}" /min cmd /d /c "${loopFile}"`, ''].join('\r\n'));
    console.log(`✅ 자동 시작 등록 (꺼지면 다시 켜짐): ${cmdFile}`);
    if (linkOpct) {
      run('setx', [OPCT_ENV, url]);
      console.log(`✅ OPCT 연결: ${OPCT_ENV}=${url} (사용자 환경 변수)`);
    }
    // 이미 켜져 있으면: 끄면 반복 실행기가 새 코드로 다시 켬. 꺼져 있으면: 지금 켬
    if (await isUp(port)) {
      await askShutdown(port);
      await sleep(5000);
      const still = await isUp(port);
      if (still && still.version !== VERSION) {
        // 예전 버전(0.1.0)은 끄기 요청을 모름 → 창 제목과 포트로 찾아서 끔
        run('taskkill', ['/FI', `WINDOWTITLE eq ${WIN_TITLE}*`, '/T', '/F'], { quiet: true });
        run('powershell.exe', ['-NoProfile', '-Command',
          `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`], { quiet: true });
        await sleep(1500);
      }
    }
    if (!(await isUp(port))) run('cmd.exe', ['/d', '/c', cmdFile], { quiet: true });
  } else {
    const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
    const unit = path.join(unitDir, 'opct-tool-adapter.service');
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(unit, `[Unit]
Description=OPCT tool-calling adapter for local LLMs
After=network.target

[Service]
Environment=ADAPTER_PORT=${port}
ExecStart="${node}" "${BIN}" start
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`);
    const ok = run('systemctl', ['--user', 'daemon-reload']).ok
      && run('systemctl', ['--user', 'enable', 'opct-tool-adapter.service']).ok
      && run('systemctl', ['--user', 'restart', 'opct-tool-adapter.service']).ok;
    console.log(ok ? `✅ 자동 시작 등록 (systemd --user, 꺼지면 다시 켜짐): ${unit}` : `⚠️ systemd 등록 실패. 직접 실행하세요: "${node}" "${BIN}" start`);
    if (linkOpct) {
      const envDir = path.join(os.homedir(), '.config', 'environment.d');
      fs.mkdirSync(envDir, { recursive: true });
      fs.writeFileSync(path.join(envDir, 'opct-tool-adapter.conf'), `${OPCT_ENV}=${url}\n`);
      console.log(`✅ OPCT 연결: ${OPCT_ENV}=${url} (~/.config/environment.d, 다시 로그인하면 적용)`);
    }
  }

  // 켜졌는지 확인
  let st = null;
  for (let i = 0; i < 10 && !st; i++) { await sleep(800); st = await isUp(port); }
  if (st) console.log(`✅ 어댑터 실행 중 (${st.version}) · 모델 서버 ${st.upstream}`);
  else console.log(`⚠️ 어댑터가 아직 응답하지 않습니다. 잠시 뒤 "adapter doctor" 로 확인하세요. 로그: ${logDir}`);
  if (linkOpct) console.log('\n👉 OPCT 앱을 완전히 종료한 뒤 다시 켜야 적용됩니다.');
  console.log(`   상태 확인: ${url}/adapter/status`);
}

export async function uninstall({ port = 11435 } = {}) {
  if (process.platform === 'darwin') {
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
    run('launchctl', ['bootout', `gui/${process.getuid()}`, plist], { quiet: true });
    if (fs.existsSync(plist)) fs.rmSync(plist);
    run('launchctl', ['unsetenv', OPCT_ENV], { quiet: true });
  } else if (process.platform === 'win32') {
    const cmdFile = path.join(winStartupDir(), 'opct-tool-adapter.cmd');
    if (fs.existsSync(cmdFile)) fs.rmSync(cmdFile);
    run('reg', ['delete', 'HKCU\\Environment', '/v', OPCT_ENV, '/f'], { quiet: true });
    run('taskkill', ['/FI', `WINDOWTITLE eq ${WIN_TITLE}*`, '/T', '/F'], { quiet: true }); // 반복 실행기 먼저 끄기
    await askShutdown(port);
  } else {
    run('systemctl', ['--user', 'disable', '--now', 'opct-tool-adapter.service'], { quiet: true });
    const unit = path.join(os.homedir(), '.config', 'systemd', 'user', 'opct-tool-adapter.service');
    if (fs.existsSync(unit)) fs.rmSync(unit);
    const envFile = path.join(os.homedir(), '.config', 'environment.d', 'opct-tool-adapter.conf');
    if (fs.existsSync(envFile)) fs.rmSync(envFile);
  }
  console.log('✅ 자동 시작과 OPCT 연결 설정을 지웠습니다. OPCT 를 완전히 종료한 뒤 다시 켜면 Ollama 에 직접 연결됩니다.');
}

/** macOS: 로그인할 때 OPCT 연결 설정을 다시 등록 (launchctl setenv 는 재부팅하면 사라지므로) */
export function relinkOpctOnStart(port) {
  if (process.platform === 'darwin') run('launchctl', ['setenv', OPCT_ENV, `http://127.0.0.1:${port}`], { quiet: true });
}

/** OPCT 가 실제로 보게 될 AIHQ_OLLAMA_URL 값 (OS 에 등록된 값) */
function registeredOpctUrl() {
  if (process.platform === 'darwin') return run('launchctl', ['getenv', OPCT_ENV], { quiet: true }).out;
  if (process.platform === 'win32') {
    const r = run('reg', ['query', 'HKCU\\Environment', '/v', OPCT_ENV], { quiet: true });
    const m = /AIHQ_OLLAMA_URL\s+REG_\w+\s+(\S+)/i.exec(r.out);
    return m ? m[1] : '';
  }
  try {
    const t = fs.readFileSync(path.join(os.homedir(), '.config', 'environment.d', 'opct-tool-adapter.conf'), 'utf8');
    return (/AIHQ_OLLAMA_URL=(\S+)/.exec(t) || [])[1] || '';
  } catch { return ''; }
}

export async function doctor({ port } = {}) {
  const cfg = loadConfig(port ? { port } : {});
  const p = cfg.port;
  const problems = [];
  console.log(`opct-tool-adapter ${VERSION} 진단\n`);

  // 1) 어댑터
  const st = await isUp(p);
  if (st) console.log(`✅ 어댑터 실행 중: http://127.0.0.1:${p} (${st.version}, ${Math.round(st.uptimeSec / 60)}분째)`);
  else {
    console.log(`❌ 어댑터가 꺼져 있습니다: http://127.0.0.1:${p}`);
    problems.push('어댑터를 켜세요: install 을 다시 실행하거나 start 로 켭니다.');
  }

  // 2) 모델 서버 (어댑터를 거치지 않고 직접)
  const upstream = st?.upstream || cfg.upstream;
  try {
    const r = await fetch(`${upstream}${cfg.upstreamKind === 'lmstudio' ? '/v1/models' : '/api/tags'}`, { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    const models = cfg.upstreamKind === 'lmstudio' ? (j.data || []).map((m) => m.id) : (j.models || []).map((m) => m.name);
    console.log(`✅ 모델 서버 연결: ${upstream} · 모델 ${models.length}개${models.length ? ` (${models.slice(0, 5).join(', ')}${models.length > 5 ? ' …' : ''})` : ''}`);
    if (!models.length) problems.push('모델 서버에 모델이 없습니다 → ollama pull <모델> 로 받으세요.');
  } catch (e) {
    console.log(`❌ 모델 서버에 연결할 수 없습니다: ${upstream} (${e.message})`);
    problems.push('Ollama(또는 LM Studio)를 켜세요.');
  }

  // 3) 어댑터를 거친 모델 목록 (OPCT 가 보는 것과 같음)
  if (st) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/api/tags`, { signal: AbortSignal.timeout(3000) });
      const j = await r.json();
      console.log(`✅ 어댑터를 거친 모델 목록: ${(j.models || []).length}개 (OPCT 가 보는 목록)`);
    } catch (e) {
      console.log(`❌ 어댑터를 거친 모델 목록을 받지 못함: ${e.message}`);
      problems.push('어댑터가 모델 서버에 닿지 못합니다 → 설정의 upstream 주소를 확인하세요.');
    }
  }

  // 4) OPCT 연결 설정
  const reg = registeredOpctUrl();
  const want = `http://127.0.0.1:${p}`;
  if (!reg) console.log(`ℹ️ OPCT 연결 설정(${OPCT_ENV})이 없습니다 → OPCT 는 Ollama 에 직접 연결 (어댑터를 거치지 않음)`);
  else if (reg.replace(/\/$/, '') === want) console.log(`✅ OPCT 연결 설정: ${OPCT_ENV}=${reg}`);
  else {
    console.log(`⚠️ OPCT 연결 설정이 다른 주소입니다: ${OPCT_ENV}=${reg} (어댑터: ${want})`);
    problems.push('install 을 다시 실행해 OPCT 연결 주소를 맞추세요.');
  }
  if (reg && !st) problems.unshift('OPCT 는 어댑터를 보도록 설정되어 있는데 어댑터가 꺼져 있습니다. 이 상태에서는 OPCT 가 로컬 모델을 전혀 찾지 못해 "실행 가능한 AI 모델이 없다"고 나옵니다.');

  // 5) 모델별 상태: CPU 로 넘어간 모델, 컨텍스트
  for (const [m, prof] of Object.entries(st?.models || {})) {
    const bits = [];
    if (prof.mode) bits.push(`방식 ${prof.mode === 'json' ? 'JSON' : '기본'}`);
    if (prof.maxCtx) bits.push(`모델 한도 ${prof.maxCtx.toLocaleString()}`);
    if (prof.numCtx) bits.push(`쓰는 컨텍스트 ${prof.numCtx.toLocaleString()}`);
    if (prof.cpuOffloadPct != null) bits.push(`CPU 사용 ${prof.cpuOffloadPct}%`);
    console.log(`   · ${m}: ${bits.join(' · ') || '기록 없음'}`);
    if (prof.cpuOffloadPct >= 10) problems.push(`${m} 는 약 ${prof.cpuOffloadPct}% 가 CPU 에서 돌아 매우 느립니다 (GPU 메모리 부족). OPCT 는 한 단계를 240초까지만 기다리므로 더 작은 모델을 쓰거나, 설정의 maxNumCtx 를 줄이세요.`);
  }

  // 6) 최근 오류
  const errs = (st?.recent || []).filter((r) => !r.ok).slice(0, 3);
  if (errs.length) {
    console.log('\n최근 오류:');
    for (const e of errs) console.log(`  - ${e.at} ${e.model}${e.elapsed_ms ? ` (${Math.round(e.elapsed_ms / 1000)}초)` : ''}: ${String(e.error).slice(0, 200)}`);
  }
  console.log(problems.length
    ? `\n해결할 것:\n${problems.map((x, i) => `  ${i + 1}. ${x}`).join('\n')}`
    : '\n문제 없음 👍  (설치·업데이트 뒤 OPCT 를 완전히 종료하고 다시 켰는지도 확인하세요)');
  return problems.length ? 2 : 0;
}
