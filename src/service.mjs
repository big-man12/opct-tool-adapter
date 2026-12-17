// 자동 시작 등록 / OPCT 연결 설정 (macOS · Windows · Linux)
//   install   : 로그인할 때 어댑터가 자동으로 켜지게 등록 + OPCT 가 어댑터를 거치도록 AIHQ_OLLAMA_URL 등록
//   uninstall : 위 두 가지를 되돌림 (OPCT 는 다시 Ollama 에 직접 연결)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dataDir } from './config.mjs';

const LABEL = 'com.opct-tool-adapter';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'adapter.mjs');
const OPCT_ENV = 'AIHQ_OLLAMA_URL';

function run(cmd, args, { quiet = false } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
  if (!quiet && r.status !== 0) {
    const msg = (r.stderr || r.stdout || '').trim();
    if (msg) console.log(`   (${cmd} ${args.join(' ')} → ${msg.split('\n')[0]})`);
  }
  return r.status === 0;
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function install({ port = 11435, linkOpct = true } = {}) {
  const node = process.execPath;
  const url = `http://127.0.0.1:${port}`;
  const logDir = path.join(dataDir(), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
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
    run('launchctl', ['bootout', `gui/${uid}`, plist], { quiet: true });
    if (!run('launchctl', ['bootstrap', `gui/${uid}`, plist])) run('launchctl', ['load', '-w', plist]);
    console.log(`✅ 자동 시작 등록: ${plist}`);
    if (linkOpct) {
      run('launchctl', ['setenv', OPCT_ENV, url]);
      console.log(`✅ OPCT 연결: ${OPCT_ENV}=${url} (로그인할 때마다 어댑터가 다시 등록)`);
      console.log('   → OPCT 앱을 완전히 종료(Cmd+Q)한 뒤 다시 켜야 적용됩니다.');
    }
  } else if (process.platform === 'win32') {
    const startup = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const cmdFile = path.join(startup, 'opct-tool-adapter.cmd');
    fs.mkdirSync(startup, { recursive: true });
    // 창을 최소화해서 실행 (작업 표시줄에 "opct-tool-adapter" 로 보임 → 켜져 있는지 확인 가능)
    fs.writeFileSync(cmdFile, [
      '@echo off',
      `set ADAPTER_PORT=${port}`,
      `start "opct-tool-adapter" /min "${node}" "${BIN}" start`,
      '',
    ].join('\r\n'));
    console.log(`✅ 자동 시작 등록: ${cmdFile}`);
    if (linkOpct) {
      run('setx', [OPCT_ENV, url]);
      console.log(`✅ OPCT 연결: ${OPCT_ENV}=${url} (사용자 환경 변수)`);
      console.log('   → OPCT 앱을 완전히 종료한 뒤 다시 켜야 적용됩니다.');
    }
    run('cmd.exe', ['/d', '/c', cmdFile], { quiet: true }); // 지금 바로 한 번 켜기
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
Restart=on-failure

[Install]
WantedBy=default.target
`);
    const ok = run('systemctl', ['--user', 'daemon-reload']) && run('systemctl', ['--user', 'enable', '--now', 'opct-tool-adapter.service']);
    console.log(ok ? `✅ 자동 시작 등록 (systemd --user): ${unit}` : `⚠️ systemd 등록 실패. 직접 실행하세요: "${node}" "${BIN}" start`);
    if (linkOpct) {
      const envDir = path.join(os.homedir(), '.config', 'environment.d');
      fs.mkdirSync(envDir, { recursive: true });
      fs.writeFileSync(path.join(envDir, 'opct-tool-adapter.conf'), `${OPCT_ENV}=${url}\n`);
      console.log(`✅ OPCT 연결: ${OPCT_ENV}=${url} (~/.config/environment.d, 다시 로그인하면 적용)`);
    }
  }
  console.log(`\n확인: 브라우저에서 ${url}/adapter/status`);
}

export function uninstall() {
  if (process.platform === 'darwin') {
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
    run('launchctl', ['bootout', `gui/${process.getuid()}`, plist], { quiet: true });
    if (fs.existsSync(plist)) fs.rmSync(plist);
    run('launchctl', ['unsetenv', OPCT_ENV], { quiet: true });
  } else if (process.platform === 'win32') {
    const cmdFile = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'opct-tool-adapter.cmd');
    if (fs.existsSync(cmdFile)) fs.rmSync(cmdFile);
    run('reg', ['delete', 'HKCU\\Environment', '/v', OPCT_ENV, '/f'], { quiet: true });
    run('taskkill', ['/FI', 'WINDOWTITLE eq opct-tool-adapter*', '/F'], { quiet: true });
  } else {
    run('systemctl', ['--user', 'disable', '--now', 'opct-tool-adapter.service'], { quiet: true });
    const unit = path.join(os.homedir(), '.config', 'systemd', 'user', 'opct-tool-adapter.service');
    if (fs.existsSync(unit)) fs.rmSync(unit);
    const envFile = path.join(os.homedir(), '.config', 'environment.d', 'opct-tool-adapter.conf');
    if (fs.existsSync(envFile)) fs.rmSync(envFile);
  }
  console.log('✅ 자동 시작과 OPCT 연결 설정을 지웠습니다. OPCT 를 다시 켜면 Ollama 에 직접 연결됩니다.');
}

/** macOS: 로그인할 때 OPCT 연결 설정을 다시 등록 (launchctl setenv 는 재부팅하면 사라지므로) */
export function relinkOpctOnStart(port) {
  if (process.platform === 'darwin') run('launchctl', ['setenv', OPCT_ENV, `http://127.0.0.1:${port}`], { quiet: true });
}
