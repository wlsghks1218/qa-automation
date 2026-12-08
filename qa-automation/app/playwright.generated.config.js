// 프로그램이 생성한 테스트(tests/generated) 실행 전용 설정
const { defineConfig, devices } = require('@playwright/test');
const path = require('path');
const fs = require('fs');
const { WORKSPACE, GENERATED_DIR } = require('./paths');

const BROWSERS = {
  // channel 'chromium': 별도 Headless Shell 없이 전체 Chromium 으로 백그라운드 실행 (설치 파일 용량 절감)
  chromium: { name: 'Chrome', use: { ...devices['Desktop Chrome'], channel: 'chromium' } },
  webkit: { name: 'Safari', use: { ...devices['Desktop Safari'] } },
  firefox: { name: 'Firefox', use: { ...devices['Desktop Firefox'] } },
};

module.exports = defineConfig({
  testDir: path.join(GENERATED_DIR, process.env.QA_TEST_SUBDIR || ''),
  outputDir: path.join(WORKSPACE, 'test-results'),
  fullyParallel: true,
  // 같은 사이트에 동시 접속이 몰리면 응답이 늦어져 무더기 타임아웃이 나므로 동시 실행 수를 제한
  workers: Number(process.env.QA_WORKERS || 4),
  timeout: 60 * 1000,
  // 화면은 이미 열린 상태에서 확인하므로 5초면 충분. 길면 실패 하나가 케이스 제한 시간(60초)을 다 쓴다
  expect: { timeout: 5 * 1000 },
  // 네트워크 일시 지연 대비 1회 재시도. 재시도로 통과한 테스트는 결과에 '불안정'으로 표시된다
  retries: 1,
  use: {
    // 클릭 · 입력 하나가 멈추면(화면 밖 요소 등) 테스트 전체 제한 시간을 다 쓰지 않고 바로 실패로 기록
    actionTimeout: 15 * 1000,
    navigationTimeout: 30 * 1000,
    // 앱에서 저장한 로그인 상태가 있으면 모든 테스트를 로그인된 상태로 시작
    ...(process.env.QA_STORAGE_STATE && fs.existsSync(process.env.QA_STORAGE_STATE) ? { storageState: process.env.QA_STORAGE_STATE } : {}),
    // 저장된 로그인으로 실행할 때는 트레이스를 남기지 않는다 (트레이스에 쿠키 · 저장소 · 요청 헤더가 그대로 들어감)
    trace: process.env.QA_STORAGE_STATE ? 'off' : 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  // QA_BROWSERS=chromium,webkit,firefox (기본 chromium). WebKit 은 Safari 와 같은 엔진
  projects: (process.env.QA_BROWSERS || 'chromium')
    .split(',')
    .map((b) => b.trim())
    .filter((b) => BROWSERS[b])
    .map((b) => BROWSERS[b]),
});
