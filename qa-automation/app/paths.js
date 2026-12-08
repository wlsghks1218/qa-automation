const path = require('path');
const fs = require('fs');

// 코드 위치(읽기 전용)와 데이터 위치(쓰기 가능)를 분리한다.
//  - 개발 모드: 모두 프로젝트 폴더
//  - 서버 실행(npm start): scripts/serve.js 가 QA_* 환경변수로 사용자 데이터 폴더(%APPDATA%QA_Automation_KC)를 지정

const CODE_ROOT = path.join(__dirname, '..');
const USER_DIR = process.env.QA_USER_DIR || CODE_ROOT; // .env, settings.json
const WORKSPACE = process.env.QA_WORKSPACE || CODE_ROOT; // 생성된 테스트, test-results

const paths = {
  CODE_ROOT,
  USER_DIR,
  WORKSPACE,
  ENV_PATH: path.join(USER_DIR, '.env'),
  SETTINGS_PATH: path.join(USER_DIR, 'settings.json'),
  // 사이트별 로그인 상태(쿠키·저장소). 계정 권한이 담기므로 이 PC 에만 두고 결과 폴더·git 에 넣지 않는다
  AUTH_DIR: path.join(USER_DIR, 'auth'),
  LOGIN_SCRIPT: path.join(CODE_ROOT, 'scripts', 'login-session.js'),
  GENERATED_DIR: path.join(WORKSPACE, 'tests', 'generated'),
  DEFAULT_RESULTS_DIR: process.env.QA_DEFAULT_RESULTS || path.join(CODE_ROOT, 'results'),
  GENERATOR: path.join(CODE_ROOT, 'scripts', 'generate-specs.js'),
  PLAYWRIGHT_CONFIG: path.join(__dirname, 'playwright.generated.config.js'),
  PLAYWRIGHT_CLI: path.join(path.dirname(require.resolve('@playwright/test/package.json')), 'cli.js'),
};

/** 작업 폴더가 따로 있을 때: 생성된 spec 이 import 하는 공통 헬퍼를 작업 폴더로 복사 (코드와 항상 동일하게) */
function prepareWorkspace() {
  if (WORKSPACE === CODE_ROOT) return;
  const dest = path.join(WORKSPACE, 'tests', 'support');
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(path.join(CODE_ROOT, 'tests', 'support', 'site.ts'), path.join(dest, 'site.ts'));
}

module.exports = { ...paths, prepareWorkspace };
