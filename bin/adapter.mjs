#!/usr/bin/env node
// opct-tool-adapter — 어떤 로컬 모델이든 툴 콜링이 되게 해 주는 중계 서버
//
//   adapter start [--port 11435] [--upstream http://127.0.0.1:11434] [--lmstudio]   어댑터 켜기
//   adapter status                                                                  상태 보기
//   adapter check  [--models a,b] [--direct]                                        모델별 도구 호출 점검
//   adapter bench  --model <이름>                                                    어댑터 거치는 시간 측정
//   adapter install [--no-link]                                                     자동 시작 + OPCT 연결 (업데이트 때도 다시 실행)
//   adapter uninstall                                                               되돌리기
//   adapter doctor                                                                  어댑터·모델 서버·OPCT 연결 진단
import { createAdapterServer } from '../src/server.mjs';
import { VERSION } from '../src/config.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'start';
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const [major] = process.versions.node.split('.').map(Number);
if (major < 20) {
  console.error(`Node.js 20 이상이 필요합니다 (지금: ${process.versions.node}).`);
  process.exit(1);
}

async function main() {
  if (cmd === 'help' || flag('help')) {
    console.log(`opct-tool-adapter ${VERSION}
  start      어댑터 켜기 (--port, --upstream, --lmstudio, --mode auto|json|native)
  status     상태 보기
  check      설치된 모델의 도구 호출 점검 (--models a,b  --direct: 어댑터 없이 비교)
  bench      어댑터를 거칠 때 늘어나는 시간 측정 (--model 이름)
  install    로그인 때 자동 시작 + OPCT 가 어댑터를 거치게 설정 (--no-link: OPCT 설정은 안 함)
             이미 켜져 있으면 새 코드로 다시 켬 → 업데이트할 때도 이 명령
  uninstall  위 설정 되돌리기
  doctor     어댑터·모델 서버·OPCT 연결 상태 진단과 해결 방법`);
    return;
  }
  if (cmd === 'start') {
    const overrides = {};
    if (flag('port')) overrides.port = Number(flag('port'));
    if (typeof flag('upstream') === 'string') overrides.upstream = flag('upstream');
    if (flag('lmstudio')) { overrides.upstreamKind = 'lmstudio'; if (!overrides.upstream) overrides.upstream = 'http://127.0.0.1:1234'; }
    if (typeof flag('mode') === 'string') overrides.mode = flag('mode');
    let shutdown = () => {};
    overrides.onShutdown = () => shutdown();
    const { server, cfg, profiles } = createAdapterServer(overrides);
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') console.error(`${cfg.port} 번 포트를 이미 쓰고 있습니다. 어댑터가 이미 켜져 있거나 다른 프로그램이 쓰는 중입니다. (--port 로 바꿀 수 있음)`);
      else console.error(err);
      process.exit(1);
    });
    server.listen(cfg.port, cfg.host, async () => {
      console.log(`opct-tool-adapter ${VERSION}`);
      console.log(`  어댑터 주소 : http://${cfg.host}:${cfg.port}   (앱에는 이 주소를 Ollama 주소로 넣으세요)`);
      console.log(`  모델 서버   : ${cfg.upstream} (${cfg.upstreamKind})`);
      console.log(`  상태 보기   : http://${cfg.host}:${cfg.port}/adapter/status`);
      console.log('  끄기        : Ctrl+C\n');
      if (flag('link-opct')) {
        const { relinkOpctOnStart } = await import('../src/service.mjs');
        relinkOpctOnStart(cfg.port);
      }
    });
    shutdown = () => { profiles.flush(); server.close(); process.exit(0); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }
  if (cmd === 'status') {
    const port = Number(flag('port')) || Number(process.env.ADAPTER_PORT) || 11435;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/adapter/status`, { signal: AbortSignal.timeout(3000) });
      const s = await r.json();
      console.log(`✅ 켜져 있음 · ${s.version} · 모델 서버 ${s.upstream} · ${Math.round(s.uptimeSec / 60)}분째`);
      console.log(`   도구 요청 ${s.counters.toolRequests}건 (보정 ${s.counters.fixed}건, 오류 ${s.counters.errors}건) · 그대로 전달 ${s.counters.passthrough}건`);
      for (const [m, p] of Object.entries(s.models || {})) {
        console.log(`   - ${m}: 방식 ${p.mode || '자동'}${p.numCtx ? ` · 컨텍스트 ${p.numCtx}` : ''} · 성공 ${p.ok || 0} · 보정 후 성공 ${p.fixed || 0} · 실패 ${p.failed || 0}`);
      }
    } catch {
      console.log(`❌ 어댑터가 꺼져 있습니다 (http://127.0.0.1:${port})`);
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === 'check' || cmd === 'bench') {
    const { runCheck, runBench } = await import('../tools/check-models.mjs');
    process.exitCode = cmd === 'check' ? await runCheck(argv) : await runBench(argv);
    return;
  }
  if (cmd === 'install' || cmd === 'uninstall' || cmd === 'doctor') {
    const svc = await import('../src/service.mjs');
    const port = Number(flag('port')) || Number(process.env.ADAPTER_PORT) || 11435;
    if (cmd === 'install') await svc.install({ port, linkOpct: !flag('no-link') });
    else if (cmd === 'uninstall') await svc.uninstall({ port });
    else process.exitCode = await svc.doctor({ port });
    return;
  }
  console.error(`알 수 없는 명령: ${cmd} (adapter help 참고)`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
