// QA_Automation_KC 서버 실행: 이 PC 에서 서버(분석 · TC 작성 · 테스트 실행 · 저장)를 켜고,
// Cloudflare 주소로 화면을 열어 브라우저로 쓰게 한다. 데스크톱 앱은 없다.
//
//   npm start               서버 + Cloudflare 주소 (접속 키가 든 링크를 출력 · share-link.txt 에 저장)
//   npm run start:local     서버만 (이 PC 브라우저에서 http://127.0.0.1:4780)
//
// 데이터 위치(예전 데스크톱 앱과 같은 곳): 설정 · TC 묶음 = %APPDATA%\QA_Automation_KC, 결과 = 문서\QA_Automation_KC
const fs = require('fs');
const os = require('os');
const path = require('path');

const CODE_ROOT = path.join(__dirname, '..');
const dataDir = process.env.QA_USER_DIR || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'QA_Automation_KC');
process.env.QA_USER_DIR = dataDir;
process.env.QA_WORKSPACE = process.env.QA_WORKSPACE || path.join(dataDir, 'workspace');
process.env.QA_DEFAULT_RESULTS = process.env.QA_DEFAULT_RESULTS || path.join(os.homedir(), 'Documents', 'QA_Automation_KC');
// 테스트 브라우저: build/pw-browsers 가 있으면 그것 (npm run browsers 로 받음), 없으면 Playwright 기본 위치
const bundled = path.join(CODE_ROOT, 'build', 'pw-browsers');
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync(bundled)) process.env.PLAYWRIGHT_BROWSERS_PATH = bundled;
// 작업 폴더에 생성된 테스트 코드가 @playwright/test 를 찾을 수 있게
process.env.NODE_PATH = path.join(CODE_ROOT, 'node_modules');
require('module').Module._initPaths();
fs.mkdirSync(process.env.QA_WORKSPACE, { recursive: true });

const server = require('../app/server');
const port = Number(process.env.QA_PORT || 4780);
const share = !process.argv.includes('--no-share');

server
  .start({ port })
  .then(async (url) => {
    console.log(`${server.APP_NAME} v${server.VERSION} 서버 실행 중: ${url} (이 PC 에서만)`);
    console.log(`데이터: ${dataDir}`);
    if (!share) return;
    try {
      const v = await server.startShare();
      fs.writeFileSync(path.join(dataDir, 'share-link.txt'), `${v.link}\n`, 'utf-8');
      console.log(`\n도메인 주소 (접속 키 포함 — 같이 쓸 사람에게만):\n  ${v.link}\n`);
      console.log('새 주소는 열리기까지 30초쯤 걸릴 수 있습니다. 이 창을 닫으면 서버와 주소가 함께 꺼집니다.');
    } catch (e) {
      console.error(`Cloudflare 주소를 열지 못했습니다: ${e.message}`);
    }
  })
  .catch((e) => {
    console.error(e.code === 'EADDRINUSE' ? `포트 ${port} 를 이미 쓰고 있습니다 (서버가 이미 켜져 있나요?). QA_PORT 로 다른 포트를 지정할 수 있습니다.` : e.message);
    process.exit(1);
  });

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.stopShare(); process.exit(0); });
