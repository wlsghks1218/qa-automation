# QA_Automation_KC

URL 또는 기획서(PDF)를 넣으면 테스트 케이스(TC)를 자동으로 만들고 실행해서 결과를 보여주는 프로그램입니다. 서버는 이 PC(Windows)에서 돌고, 화면은 브라우저 · Cloudflare 주소로 씁니다 (설치하는 앱 없음).

## 사용 방법

화면 왼쪽 메뉴입니다.

1. **TC 작성**: 아래 세 입력란 중 하나 이상을 채웁니다 (기획서 파일 · 링크는 여러 개 가능). 만든 TC 는 실행하지 않고 **TC 묶음**으로 저장됩니다.
   - **기획서 첨부**: PDF · 이미지 · TXT · MD 를 사내 LLM 이 읽고 TC 를 씁니다. 내 TC 파일(CSV)은 AI 없이 그대로 가져옵니다.
   - **기획서 링크**: 위키 · Confluence · Notion · Google Docs 처럼 브라우저로 열리는 기획서 주소. 페이지를 열어 화면 구간마다 캡처해 읽습니다.
   - **역 TC**: 사이트 URL. 하네스가 화면 요소를 직접 눌러 보고 지금 동작으로 TC 를 만듭니다 (AI 불필요). **AI 로 TC 작성**은 여기에 사내 LLM 이 기대 동작 TC 와 화면 이슈를 추가합니다.
   - 기획서 문서 · 링크에 **실제 사이트 URL** 을 함께 넣으면 기획서 TC 를 화면 요소와 짝지어 TC Run 에서 자동 실행할 수 있습니다.
2. **TC 보기**: 저장된 TC 묶음을 고르면 TC 마다 과정 · 기대 결과 · 근거를 봅니다. 이름 바꾸기 · 삭제도 여기서 합니다.
3. **TC Run**: TC 묶음과 실행할 TC 를 고르고(전체 · 페이지별 · 지난번 실패만), 브라우저(Chrome · Safari(WebKit) · Firefox)를 골라 실행합니다. 다시 분석하지 않고 저장된 테스트를 그대로 실행합니다.
4. **Dashboard**: TC 묶음의 실행 결과를 모아 보여줍니다 (실행별 결과 · 페이지별 최근 결과 · 자주 실패한 TC).
5. **Work Flow**: 이 프로그램의 동작 흐름 설명서 (PDF 와 같은 내용, 버전을 올리면 자동으로 최신).
6. **Update Log**: 버전별 변경 기록.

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


## 서버 실행 (이 PC)

```bash
npm install
npm run browsers       # 처음 한 번: 테스트 브라우저(Chromium · WebKit · Firefox) 받기
npm start              # 서버 + Cloudflare 주소. 접속 키가 든 링크를 출력 (%APPDATA%\QA_Automation_KC\share-link.txt 에도 저장)
npm run start:local    # 서버만: 이 PC 브라우저에서 http://127.0.0.1:4780
```

- 화면(F/E)은 브라우저로 쓰고, 분석 · TC 작성 · 테스트 실행 · 저장 · 사내 LLM(B/E)은 이 PC 에서 돕니다. **이 PC 와 서버 창이 켜져 있는 동안만** 접속됩니다.
- **고정 주소**: `%APPDATA%QA_Automation_KCsettings.json` 에 `"namedTunnel": { "name": "kc-qa", "host": "qa.kcplayground.com" }` 가 있으면 그 주소로 엽니다 (지금 설정). 처음 한 번만: `cloudflared tunnel login` (브라우저에서 도메인 선택) → `cloudflared tunnel create kc-qa` → `cloudflared tunnel route dns kc-qa qa.kcplayground.com`.
- namedTunnel 이 없으면 계정 없이 쓰는 임시 주소(trycloudflare.com)라 서버를 다시 켤 때마다 바뀝니다. 링크에 접속 키가 들어 있어 키 없이는 열리지 않습니다. 화면 상단 '🔗 도메인 공유'(이 PC 에서만)에서 새 접속 키 · 끄기/켜기.
- 원격에서는 폴더 선택 · 로그인 창 · AI 설정 변경을 할 수 없습니다 (이 PC 에 창이 뜨는 기능).
- 저장된 로그인 · 비밀값은 Windows DPAPI 로 암호화합니다. 예전 데스크톱 앱이 암호화한 로그인은 열 수 없으니 다시 로그인해 저장하세요.

## 개발

```bash
npm run generate -- https://example.com --scope=all   # 생성기만 실행
npm run test:generated # 생성된 테스트만 실행
npm run selftest       # 하네스 자가 검증 (배포 전 필수)
```

| 경로 | 역할 |
|---|---|
| `scripts/serve.js` | 서버 실행 (데이터 폴더 지정 · Cloudflare 주소 열기) |
| `app/server.js` | 화면에서 받은 요청으로 분석 → 생성 → 실행 → 결과 정리, TC 묶음 · Dashboard · 도메인 공유 |
| `app/llm.js` | 사내 LLM(Ollama 등) 호출: 기획서를 글자 · 페이지 그림으로 보내고 JSON 결과를 받음 |
| `app/company.js` | 회사 기본 사내 LLM 서버 주소 (company.json) |
| `app/tc-sets.js` | TC 묶음 저장 · 목록 · 고른 TC 실행 준비 |
| `app/secure-store.js` | 로그인 · 비밀값 암호화 (Windows DPAPI) |
| `app/doc-testcases.js` | 기획서로 TC 작성, TC와 화면 요소 매핑 |
| `app/site-ai.js` | AI 로 TC 작성: 스크린샷과 요소 목록으로 TC 작성, 이슈 보고 |
| `scripts/generate-specs.js` | 하네스. 페이지 탐색, 기능 분석, 기능별 spec 생성 |
| `scripts/lib/doc-specs.js` | 매핑 결과로 기획서 기준 spec 생성 |
| `tests/support/site.ts` | 생성된 테스트가 공통으로 쓰는 실행 도구(팝업 처리 등) |

## 버전 관리

버전은 `app/version.json` 에서 관리합니다. 0.001에서 시작해 수정할 때마다 0.001씩 올립니다 (`npm run version:bump`). 버전을 올린 뒤 서버를 다시 켭니다 (`npm start`).

| 데이터 | 위치 |
|---|---|
| 설정 · TC 묶음 · 저장된 로그인(암호화) | `%APPDATA%\QA_Automation_KC\` |
| 결과 (기본값) | `문서\QA_Automation_KC\` |
