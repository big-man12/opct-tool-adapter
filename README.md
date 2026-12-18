# opct-tool-adapter

**어떤 로컬 AI 모델이든 "툴 콜링(도구 사용)"이 되게 해 주는 중계 서버**입니다.
Ollama / LM Studio 앞에 두면, 툴 콜링을 지원하지 않거나 서툰 모델도 앱 입장에서는 툴 콜링을 완벽히 지원하는 모델처럼 보입니다.

> Local LLM tool-calling adapter. Put it in front of Ollama / LM Studio and every model behaves like it supports tool calling — no app code changes. Works on macOS, Windows and Linux with Node.js 20+ and zero dependencies.

```
[OPCT · n8n · Continue …] ──▶ [opct-tool-adapter :11435] ──▶ [Ollama :11434 / LM Studio :1234]
```

- **앱 코드를 고칠 필요가 없습니다.** 앱의 Ollama 주소만 `http://127.0.0.1:11435` 로 바꾸면 됩니다.
- **도구가 없는 요청은 손대지 않고 그대로 전달**합니다(일반 대화·임베딩·모델 목록 등).
- 추가 설치 없이 **Node.js 20 이상**만 있으면 됩니다. OPCT 앱이 설치되어 있으면 앱 안의 node 를 자동으로 씁니다.

## 무엇을 해 주나요

| 모델의 문제 | 어댑터가 하는 일 |
|---|---|
| 툴 콜링 미지원 (예: gemma3, exaone) | 도구 정의를 안내문으로 바꾸고 **JSON 양식을 강제**해 도구 호출을 받아낸 뒤, 표준 `tool_calls` 로 돌려줌 |
| 필수 인자를 비운 호출 | 실행 전에 **인자 검사** → 무엇이 빠졌는지 알려 주고 다시 받음 (도구별 정밀 양식으로 애초에 막음) |
| `tool_calls` 대신 본문에 JSON 으로 적음 | 본문 속 도구 호출을 찾아 표준 `tool_calls` 로 바꿈 |
| "이제 ~하겠습니다" 처럼 말로만 진행 | 최종 답으로 넘기지 않고 지금 도구를 호출하라고 다시 받음 |
| 같은 호출을 계속 반복 | 그 도구를 한 번 빼서 다음 단계로 넘어가게 함 |
| 컨텍스트 부족 (모델마다 한도가 다르고, Ollama 는 GPU 메모리 24GB 미만이면 기본 4k) | 모델 한도를 알아내고, 보내기 **전에** 필요한 크기를 계산해 `num_ctx` 를 맞춤. 한도를 넘으면 오래된 도구 결과를 줄여서 보냄 (아래 참고) |
| 오래 걸리는 응답이 앱 쪽에서 5분 만에 끊김 | 응답을 일찍 시작하고 연결 유지 신호를 보내 끊기지 않게 함 |
| 앱이 정해 둔 대기 시간을 넘김 (OPCT 는 한 단계 240초 고정) | 그 시간 안에 답하도록 다시 묻는 횟수를 줄이고, 넘길 것 같으면 **원인(CPU 사용·긴 컨텍스트)을 적어** 미리 알려 줌 |
| 모델이 GPU 에 다 안 들어가 CPU 에서 돌아 느림 | 느린 응답이 오면 감지해 로그·`doctor`·오류 안내에 "모델의 약 N% 가 CPU" 로 알려 줌 |
| 모델이 멈춤 | 첫 글자 대기 / 글자 사이 대기로 멈춤을 감지해 빨리 알려 줌 |

모델마다 어떤 방식이 맞는지(기본 툴 콜링 / JSON 방식), 필요한 컨텍스트가 얼마인지는 `~/.opct-tool-adapter/models.json` 에 기억해서 다음부터는 시행착오 없이 처리합니다.

## 설치 · 업데이트

### macOS · Linux (한 줄)
```bash
curl -fsSL https://raw.githubusercontent.com/big-man12/opct-tool-adapter/main/install.sh | bash
```

### Windows (PowerShell 한 줄)
```powershell
irm https://raw.githubusercontent.com/big-man12/opct-tool-adapter/main/install.ps1 | iex
```

설치하면 다음을 해 줍니다.
1. 로그인할 때 어댑터가 자동으로 켜지게 등록 (macOS LaunchAgent / Windows 시작 프로그램 / Linux systemd --user)
2. OPCT 가 어댑터를 거치도록 `AIHQ_OLLAMA_URL=http://127.0.0.1:11435` 등록

**OPCT 앱을 완전히 종료한 뒤 다시 켜면 적용됩니다.** OPCT 설치 폴더는 건드리지 않습니다.

어댑터가 꺼지면 OPCT 가 로컬 모델을 찾지 못하므로, 자동 시작은 **꺼져도 다시 켜지게** 등록됩니다.

### 업데이트
**설치할 때와 같은 한 줄 명령을 다시 실행**하면 됩니다. 새 코드를 받아 덮어쓰고, 켜져 있던 어댑터를 새 코드로 다시 켭니다.
설정(`config.json`)과 모델별 기억(`models.json`)은 `~/.opct-tool-adapter` 에 따로 있어서 그대로 남습니다.

### 직접 받아서 쓰기
저장소를 내려받은 뒤 OS 에 맞는 스크립트를 더블클릭/실행하세요.

| | 켜기 | 자동 시작 + OPCT 연결 | 되돌리기 | 진단 | 모델 점검 |
|---|---|---|---|---|---|
| macOS | `scripts/mac/start-adapter.command` | `scripts/mac/install.command` | `scripts/mac/uninstall.command` | `scripts/mac/doctor.command` | `scripts/mac/check-models.command` |
| Windows | `scripts\windows\start-adapter.bat` | `scripts\windows\install.bat` | `scripts\windows\uninstall.bat` | `scripts\windows\doctor.bat` | `scripts\windows\check-models.bat` |
| Linux | `scripts/linux/start-adapter.sh` | `scripts/linux/install.sh` | `scripts/linux/uninstall.sh` | `node bin/adapter.mjs doctor` | `node bin/adapter.mjs check` |

또는 명령으로:
```bash
node bin/adapter.mjs start            # 켜기
node bin/adapter.mjs install          # 자동 시작 + OPCT 연결 (--no-link: OPCT 연결 없이)
node bin/adapter.mjs uninstall        # 되돌리기
node bin/adapter.mjs status           # 상태
node bin/adapter.mjs doctor           # 진단: 어댑터 · 모델 서버 · OPCT 연결을 점검하고 해결 방법 안내
```

## 다른 앱에 붙이기
앱의 Ollama 주소(또는 OpenAI 호환 주소)를 어댑터로 바꾸면 됩니다.

| 앱이 쓰는 형식 | 주소 |
|---|---|
| Ollama (`/api/chat`) — OPCT 등 | `http://127.0.0.1:11435` |
| OpenAI 호환 (`/v1/chat/completions`) — n8n, Continue 등 | `http://127.0.0.1:11435/v1` |

LM Studio 를 쓰면: `node bin/adapter.mjs start --lmstudio` (모델 서버 `http://127.0.0.1:1234`)

## 확인하기
- **상태**: 브라우저에서 `http://127.0.0.1:11435/adapter/status` — 처리 건수, 최근 기록, 모델별 기억
- **모델 점검**: `node bin/adapter.mjs check` — 설치된 모델을 하나씩 차례로 "파일 읽고 쓰기" 과제로 시험
  - `--direct` 를 붙이면 어댑터 없이 같은 시험 → 비교 가능
- **속도**: `node bin/adapter.mjs bench --model <모델>` — 어댑터를 거칠 때 늘어나는 시간(보통 수 ms)
- 실행 로그 예:
  ```
  [12:00:01] gemma3:12b · JSON · 도구 read_file · 모델 3.2초 · 어댑터 1ms · 보정: 기본 툴 콜링 미지원 → JSON 방식
  ```
- 응답 JSON 에도 `adapter` 항목(방식, 재요청 횟수, 보정 내용, 모델 시간, 어댑터 시간)이 붙습니다. 앱은 이 항목을 무시해도 됩니다.

## 컨텍스트 자동 처리 (모델마다 다름)
같은 질문이라도 모델마다 읽을 수 있는 길이와 토큰을 세는 방식이 다릅니다. 어댑터는 모델별로 자동으로 맞춥니다.

1. **모델 한도 알아내기** — 처음 보는 모델이면 Ollama 의 `/api/show` 로 그 모델이 원래 읽을 수 있는 최대 길이를 알아내 기억
2. **모델별 토큰 비율 배우기** — 모델 서버가 알려 주는 실제 토큰 수로 "글자 몇 개가 토큰 1개인지"를 모델마다 배움
3. **보내기 전에 맞추기** — 필요한 토큰 수를 예측해 `num_ctx` 를 정해서 보냄 (모델 한도와 `maxNumCtx` 를 넘지 않게, 크기가 자주 바뀌지 않게 늘리기만 함)
4. **넘치면 줄이기** — 한도를 넘을 것 같으면 오래된 도구 결과(지난 웹 화면 내용 등)를 줄여서 보냄
5. **그래도 오류가 오면** — 늘려서 다시 요청하고, 끝까지 안 되면 원문 대신 "현재 ○○ / 필요 약 ○○ 토큰" 안내를 돌려줌

도구가 없는 요청(작업 마지막의 최종 보고 등)에도 같은 처리가 적용됩니다. 짧은 요청은 본문을 전혀 바꾸지 않습니다.
LM Studio 는 모델을 불러올 때 컨텍스트가 정해져서 요청마다 바꿀 수 없으므로, 4번(줄이기)으로만 대응합니다.
컨텍스트를 늘리면 메모리를 더 씁니다. 메모리가 적은 PC 는 `maxNumCtx` 를 줄이세요.

## 문제 해결
| 증상 | 확인 |
|---|---|
| OPCT 에 "실행 가능한 AI 모델(CLI)이 아직 준비되지 않았습니다" | 어댑터가 꺼져 있으면 OPCT 가 Ollama 를 찾지 못합니다. `doctor` 를 실행해 보세요. 설치를 다시 실행하면 켜집니다 |
| `prompt is longer than the context length` | 0.2.0 부터 자동 처리됩니다. 계속되면 `doctor` 의 최근 오류와 `maxNumCtx` 를 확인하세요 |
| `로컬 모델 응답 시간이 초과되었습니다 (240s)` | OPCT 가 한 단계를 240초까지만 기다립니다. `doctor` 에서 모델의 **CPU 사용 %** 를 확인하세요. CPU 를 쓰고 있으면 더 작은 모델로 바꾸는 것이 가장 효과적입니다 (메모리 16GB PC 예: `gemma4:e4b`, `qwen3:8b`) |
| 설치·업데이트 뒤에도 그대로 | OPCT 앱을 **완전히 종료**(트레이 아이콘까지)한 뒤 다시 켰는지 확인하세요 |
| 어댑터를 빼고 원래대로 | `uninstall` 실행 후 OPCT 다시 켜기 |

## 설정
환경 변수 > `~/.opct-tool-adapter/config.json` > 기본값 순서로 적용됩니다.

| 설정 (config.json) | 환경 변수 | 기본값 | 설명 |
|---|---|---|---|
| `port` | `ADAPTER_PORT` | `11435` | 어댑터 포트 |
| `host` | `ADAPTER_HOST` | `127.0.0.1` | 다른 PC 에서 쓰게 하려면 `0.0.0.0` |
| `upstream` | `ADAPTER_UPSTREAM` | `http://127.0.0.1:11434` | 실제 모델 서버 |
| `upstreamKind` | `ADAPTER_UPSTREAM_KIND` | `ollama` | `ollama` 또는 `lmstudio` |
| `mode` | `ADAPTER_MODE` | `auto` | `auto` / `json`(모든 모델 JSON 방식) / `native` |
| `jsonModels` | `ADAPTER_JSON_MODELS` | `gemma3\|gemma4…` | 처음부터 JSON 방식으로 보낼 모델(정규식) |
| `maxRetries` | `ADAPTER_MAX_RETRIES` | `2` | 양식·인자 오류 때 다시 묻는 횟수 |
| `maxNumCtx` | `ADAPTER_MAX_CTX` | `32768` (메모리 16GB 이하 PC 는 `16384`) | 컨텍스트 자동 확장 최대값 (메모리가 적으면 줄이세요) |
| `clientTimeoutMs` | `ADAPTER_CLIENT_TIMEOUT_MS` | `235000` | 앱이 한 요청을 기다려 주는 시간 (OPCT 240초에 맞춤, 0 이면 제한 없음) |
| `numCtx` | `ADAPTER_NUM_CTX` | `0` | 0 이면 자동, 숫자면 항상 그 값 |
| `firstTokenTimeoutMs` | `ADAPTER_FIRST_TOKEN_TIMEOUT_MS` | `180000` | 첫 글자까지 최대 대기 |
| `idleTimeoutMs` | `ADAPTER_IDLE_TIMEOUT_MS` | `60000` | 글자 사이 최대 대기 (멈춤 감지) |

## 구조
```
bin/adapter.mjs        명령 (start · status · check · bench · install · uninstall)
src/core/              순수 기능 (서버와 무관) — 도구 양식, 답 해석, 인자 검사, 대화 변환, 실수 감지
src/backend/           모델 서버 통신 (Ollama / LM Studio, 멈춤 감지, 컨텍스트 확장)
src/engine.mjs         도구가 있는 대화 한 번의 처리 흐름
src/server.mjs         HTTP 서버 (/api/chat · /v1/chat/completions · /adapter/status · 그 밖은 그대로 전달)
src/service.mjs        자동 시작 등록 / OPCT 연결 (macOS · Windows · Linux)
tools/check-models.mjs 실제 모델 점검 · 속도 측정
scripts/               OS 별 실행 스크립트
test/                  가짜 모델 서버로 전체 흐름 시험 (npm test)
```

## 한계
- 어댑터는 "모델이 올바른 도구 호출을 내게" 만들 뿐, **어떤 도구를 고를지 판단하는 능력은 모델 실력**에 달려 있습니다. 번역 전용 모델처럼 여러 단계 지시를 따르도록 학습되지 않은 모델은 도와줄 수 있는 데 한계가 있습니다.
- JSON 방식으로 처리할 때는 답을 다 받은 뒤 검사해서 돌려주므로, 앱에서 글자가 실시간으로 흘러나오지 않고 한 번에 나타납니다.
- 단계 수 제한, 최종 보고 정리 같은 **작업 흐름 관리**와 실제 도구 실행은 각 앱이 합니다.

## OPCT 와의 관계
이 프로젝트는 OPCT(CONNECT AI LAB)의 코드를 포함하지 않는 **별도의 프로그램**입니다. OPCT 가 제공하는 `AIHQ_OLLAMA_URL` 설정으로 연결될 뿐이며, OPCT 설치 파일은 수정하지 않습니다.

## 라이선스
이 저장소에는 라이선스를 지정하지 않았습니다(All rights reserved). 코드를 볼 수는 있지만, 저작권자의 허락 없이 사용·수정·재배포할 수 없습니다. 사용을 원하시면 저장소 소유자에게 문의해 주세요.
