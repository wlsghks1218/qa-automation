# QA_Automation_KC

URL 또는 기획서(PDF)를 넣으면 테스트 케이스(TC)를 자동으로 만들고 실행해서 결과를 보여주는 데스크톱 프로그램입니다. Windows와 macOS(Apple Silicon)에서 동작합니다.

## 사용 방법

화면은 탭 4개입니다.

1. **TC 작성**: URL 을 넣거나 기획서 · 내 TC 파일(CSV)을 첨부하고 **TC 작성**을 누릅니다. 만든 TC 는 실행하지 않고 **TC 묶음**으로 저장됩니다.
   - **TC 작성**: 브라우저가 화면 요소를 직접 눌러 보고 관찰한 동작으로 TC 를 만듭니다. AI 를 쓰지 않습니다.
   - **AI 로 TC 작성**: 위 TC 에 더해, 사내 LLM 이 페이지 캡처와 요소 목록을 보고 기대 동작 TC 와 화면 이슈를 추가합니다 (URL 필요).
   - 기획서를 첨부하면 사내 LLM 이 기획서를 읽고 TC 를 쓴 뒤, 실제 화면 요소와 짝지어 테스트로 만듭니다.
2. **TC 보기**: 저장된 TC 묶음을 고르면 TC 마다 과정 · 기대 결과 · 근거를 봅니다. 이름 바꾸기 · 삭제도 여기서 합니다.
3. **TC Run**: TC 묶음과 실행할 TC 를 고르고(전체 · 페이지별 · 지난번 실패만), 브라우저(Chrome · Safari(WebKit) · Firefox)를 골라 실행합니다. 다시 분석하지 않고 저장된 테스트를 그대로 실행합니다.
4. **Dashboard**: TC 묶음의 실행 결과를 모아 보여줍니다 (실행별 결과 · 페이지별 최근 결과 · 자주 실패한 TC).

### AI (사내 LLM 만 사용)

기획서 읽기와 'AI 로 TC 작성'은 **회사 서버의 사내 LLM(Ollama + Gemma 등)** 으로만 합니다. 외부 AI(Gemini · Claude · ChatGPT)는 쓰지 않으므로 기획서 · 화면 캡처가 회사 밖으로 나가지 않습니다.
회사 서버 주소는 `app/company.json` 에 넣어 배포하거나, 상단 **AI 설정**에서 입력합니다. 서버 준비 방법은 [docs/internal-llm.md](docs/internal-llm.md).
사이트 TC 작성 · 실행 · Dashboard 는 AI 없이 동작합니다.

## 동작 방식

| 입력 | 처리 | 판단 기준 |
|---|---|---|
| URL + 규칙 기반 | 브라우저가 페이지를 열고 링크, 버튼, 탭, 입력창을 하나씩 직접 눌러봅니다. 그 결과(이동, 새 탭, 모달, 펼침, 콘텐츠 노출)를 기록하고, 기록한 동작을 그대로 확인하는 테스트를 만듭니다. | 지금 사이트의 실제 동작 (회귀·기능 오류) |
| URL + AI | 규칙 기반 분석 결과와 페이지 스크린샷을 AI에 넘깁니다. AI는 요소 이름과 화면 맥락으로 기대 동작을 정해 TC를 만들고, 화면 이슈를 보고합니다. | 요소 이름·맥락상 당연한 동작 |
| 기획서만 | AI가 기획서를 읽고 TC 표를 작성합니다. 표는 CSV로 내려받을 수 있습니다. | — (실행하지 않음) |
| URL + 기획서 | 위 두 과정을 거친 뒤, AI가 기획서 TC를 실제 화면 요소와 짝지어 **기획서 기준**으로 실행합니다. | 기획서의 기대 결과 |

기획서 TC 결과는 다음 넷 중 하나로 표시됩니다.

- **통과 / 실패**: 실제로 실행한 결과입니다.
- **화면에서 못 찾음**: 기획서에 있는 기능을 화면에서 찾지 못했습니다.
- **수동 확인 필요**: 로그인, 실제 자산, 외부 연동이 필요한 TC입니다.

## 결과물 (`결과 저장 폴더/<실행시각>/`)

| 파일 | 내용 |
|---|---|
| `summary.json` | 화면에 표시되는 전체 결과 |
| `report/index.html` | Playwright HTML 리포트. 실패한 테스트의 스크린샷, 영상, 트레이스가 들어 있습니다 |
| `analysis.json` | 크롤러가 찾은 페이지와 기능 목록(기능 ID 포함) |
| `doc-testcases.csv` / `.json` | 기획서 기반 TC와 실행 결과 |
| `doc-mappings.json` | 기획서 TC와 화면 요소의 매핑 |
| `ai-testcases.csv` / `.json` | AI 테스트로 만든 TC, 실행 결과, 발견 이슈 |

## 개발

```bash
npm install
npm run app            # Electron 창으로 실행
npm run app:browser    # Electron 없이 Edge/Chrome 앱 모드로 실행 (node app/server.js)
npm run generate -- https://example.com --scope=all   # 생성기만 실행
npm run test:generated # 생성된 테스트만 실행
```

| 경로 | 역할 |
|---|---|
| `app/main.js` | Electron 진입점. 창을 띄우고 데이터 폴더를 지정합니다 |
| `app/server.js` | 화면에서 받은 요청으로 분석 → 생성 → 실행 → 결과 정리를 수행합니다 |
| `app/llm.js` | 사내 LLM(Ollama 등) 호출: 기획서를 글자 · 페이지 그림으로 보내고 JSON 결과를 받음 |
| `app/company.js` | 회사 기본 사내 LLM 서버 주소 (company.json) |
| `app/tc-sets.js` | TC 묶음 저장 · 목록 · 고른 TC 실행 준비 |
| `app/doc-testcases.js` | 기획서로 TC 작성, TC와 화면 요소 매핑 |
| `app/site-ai.js` | AI 테스트: 스크린샷과 요소 목록으로 TC 작성, 이슈 보고 |
| `scripts/generate-specs.js` | 크롤러. 페이지 탐색, 기능 분석, 기능별 spec 생성 |
| `scripts/lib/doc-specs.js` | 매핑 결과로 기획서 기준 spec 생성 |
| `tests/support/site.ts` | 생성된 테스트가 공통으로 쓰는 헬퍼(팝업 처리 등) |

## 버전 관리와 빌드

버전은 `app/version.json`에서 관리합니다. 0.001에서 시작해 수정할 때마다 0.001씩 올립니다.

```bash
npm run version:bump   # 0.001 → 0.002
npm run build:win      # dist/QA_Automation_KC_v0.002_Setup.exe
npm run build:mac      # dist/QA_Automation_KC_v0.002_arm64.dmg  (macOS에서만 가능)
```

- 설치 파일에는 실행 환경(Node), 프로그램 코드, 테스트용 브라우저(Chromium, WebKit, Firefox)가 모두 들어 있습니다. 설치할 PC에 다른 것을 미리 설치할 필요가 없습니다.
- **맥용 빌드는 macOS에서만 만들 수 있습니다.** 맥북에서 `npm run build:mac`을 실행하거나, GitHub Actions의 **Build QA_Automation_KC** 워크플로를 실행하세요. 워크플로는 Windows용과 Mac용을 함께 만듭니다.
- 맥 앱은 Apple 서명이 되어 있지 않아 처음 실행할 때 경고가 뜹니다. 앱을 우클릭한 뒤 **열기**를 누르세요. 또는 터미널에서 `xattr -dr com.apple.quarantine /Applications/QA_Automation_KC.app`를 실행하세요.

설치된 앱의 데이터 위치:

| 데이터 | Windows | macOS |
|---|---|---|
| 설정 · TC 묶음 | `%APPDATA%\QA_Automation_KC\` | `~/Library/Application Support/QA_Automation_KC/` |
| 결과 (기본값) | `문서\QA_Automation_KC\` | `~/Documents/QA_Automation_KC/` |
