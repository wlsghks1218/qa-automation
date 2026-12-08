const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const {
  ENV_PATH, SETTINGS_PATH, WORKSPACE, GENERATED_DIR, DEFAULT_RESULTS_DIR,
  GENERATOR, PLAYWRIGHT_CONFIG, PLAYWRIGHT_CLI, AUTH_DIR, LOGIN_SCRIPT, CODE_ROOT, USER_DIR, prepareWorkspace,
} = require('./paths');
require('dotenv').config({ path: ENV_PATH, quiet: true });

const { generateDocTestCases, generateLinkTestCases, mapDocToFeatures, toCsv } = require('./doc-testcases');
const { importTcFile, looksLikeTcFile, ruleMapTcs } = require('./tc-import');
const { PROVIDERS, isReady, checkLocal } = require('./llm');
const { company } = require('./company');
const { analyzeSiteWithAi } = require('./site-ai');
const { buildCasesHtml } = require('./cases-report');
const { encryptionAvailable, sealFile, openSealed, tempPath, createSecretStore, maskSecrets } = require('./secure-store');
const { normalizeRunConfig, storableConfig, secretRefsOf } = require('./run-config');
const { createProjectStore } = require('./projects');
const { findPreviousRun, compareAnalysis } = require('./compare-runs');
const { createBaselineStore } = require('./baseline');
// 테스트 진행률(완료/전체)을 출력하는 리포터 → 앱 프로그레스 바
const PROGRESS_REPORTER = path.join(__dirname, 'progress-reporter.js');
const { writeDocSpecs } = require('../scripts/lib/doc-specs');
const { prepareScenarios, GROUP: SCENARIO_GROUP } = require('../scripts/lib/scenario-specs');
const { name: APP_NAME, version: VERSION } = require('./version.json');

const PUBLIC_DIR = path.join(__dirname, 'public');
const IDLE_EXIT_MS = 60 * 1000; // 개발 모드: 창을 닫고 1분간 작업이 없으면 종료
let APP_URL = 'http://127.0.0.1';

// ─────────────────────────────────────────────────────────────
// 사용자 설정 (결과 저장 폴더 등) - settings.json
// ─────────────────────────────────────────────────────────────

// authMaxAgeDays: 저장된 로그인을 자동 삭제하기까지의 일수 (0 이면 자동 삭제 안 함)
// llmBaseUrls: 사내 LLM 처럼 주소로 연결하는 공급자의 서버 주소
// 회사 서버(company.json)가 있으면 처음 설치한 사람도 바로 사내 LLM 을 쓰도록 기본 공급자를 사내 LLM 으로
const DEFAULT_SETTINGS = { resultsDir: DEFAULT_RESULTS_DIR, llmProvider: 'local', llmModels: {}, llmBaseUrls: {}, authMaxAgeDays: 7 };

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8')) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

const settings = loadSettings();
// 승인된 기준선 저장소 (URL · 범위별)
const baselines = createBaselineStore(path.join(USER_DIR, 'baselines'));
// 비밀값(암호화) · 사이트별 마지막 실행 설정
const secrets = createSecretStore(path.join(USER_DIR, 'secrets'));
const projects = createProjectStore(path.join(USER_DIR, 'projects'));
// TC: 'TC 작성'에서 만들고 'TC 보기' · 'TC Run' · 'Dashboard' 에서 쓴다
const tcSets = require('./tc-sets').createTcSetStore({ dir: path.join(USER_DIR, 'tcsets'), playwrightCli: PLAYWRIGHT_CLI, playwrightConfig: PLAYWRIGHT_CONFIG, workspace: WORKSPACE });
// 시나리오(사용자 흐름) JSON: 사이트(host)별 폴더. QA_SCENARIO_DIR 이 있으면 그 폴더만 사용 (자가 검증용)
const SCENARIOS_ROOT = path.join(USER_DIR, 'scenarios');
const scenarioDirOf = (url) => process.env.QA_SCENARIO_DIR || path.join(SCENARIOS_ROOT, projects.hostOf(url) || '_');
const runDirs = new Map(); // 실행 ID → 결과 폴더 (폴더 설정을 바꿔도 이번 세션 결과 링크 유지)

function saveSettings() {
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf-8');
}

/** 현재 선택된 AI 공급자 설정 */
function currentLlm() {
  // 외부 AI 는 없앴다: 예전 설정(gemini · claude · openai)이 남아 있어도 사내 LLM 으로
  const provider = 'local';
  const info = PROVIDERS[provider];
  const apiKey = process.env[info.envKey];
  // 사내 LLM 주소 · 모델: 사용자가 넣은 값 → 회사 서버(company.json) → 이 PC(127.0.0.1)
  const comp = info.local ? company() : null;
  const userBase = info.local ? (settings.llmBaseUrls || {})[provider] || '' : '';
  const baseUrl = info.local ? userBase || (comp && comp.url) || info.defaultBaseUrl : undefined;
  const model = settings.llmModels[provider] || (comp && comp.model) || info.defaultModel;
  return { provider, label: info.label, local: !!info.local, apiKey, baseUrl, model, ready: isReady({ provider, apiKey, baseUrl }) };
}

function llmSettingsView() {
  return {
    provider: currentLlm().provider,
    providers: Object.entries(PROVIDERS).map(([id, p]) => ({
      id, label: p.label, keyUrl: p.keyUrl, defaultModel: p.defaultModel,
      model: settings.llmModels[id] || '', hasKey: !!process.env[p.envKey],
      local: !!p.local, baseUrl: p.local ? (settings.llmBaseUrls || {})[id] || '' : undefined,
      defaultBaseUrl: p.local ? (company() || {}).url || p.defaultBaseUrl : undefined,
    })),
    company: company(),
  };
}

function setResultsDir(dir) {
  const resolved = path.resolve(dir);
  fs.mkdirSync(resolved, { recursive: true });
  fs.accessSync(resolved, fs.constants.W_OK);
  settings.resultsDir = resolved;
  saveSettings();
}

function resolveResultFile(relPath) {
  const [id, ...rest] = decodeURIComponent(relPath).split('/');
  const base = runDirs.get(id) || path.join(settings.resultsDir, id);
  return { base, rel: rest.join('/') };
}

// OS 연동 동작. 설치된 앱(Electron)에서는 main.js 가 네이티브 대화상자로 교체한다
const hooks = {
  pickFolder: (initial) => (process.platform === 'darwin' ? pickFolderMac() : pickFolderWin(initial)),
  openPath: (dir) => spawn(process.platform === 'darwin' ? 'open' : 'explorer', [dir], { detached: true, stdio: 'ignore' }).unref(),
};

function pickFolderMac() {
  return new Promise((resolve) => {
    const child = spawn('osascript', ['-e', 'POSIX path of (choose folder with prompt "테스트 결과를 저장할 폴더를 선택하세요")']);
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString('utf-8')));
    child.on('close', () => resolve(out.trim() || null));
  });
}

/** Windows 폴더 선택 대화상자 */
function pickFolderWin(initial) {
  const ps = `
    Add-Type -AssemblyName System.Windows.Forms
    $f = New-Object System.Windows.Forms.FolderBrowserDialog
    $f.Description = '테스트 결과를 저장할 폴더를 선택하세요'
    $f.SelectedPath = '${initial.replace(/'/g, "''")}'
    $f.ShowNewFolderButton = $true
    $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }
    if ($f.ShowDialog($owner) -eq 'OK') { [Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Output $f.SelectedPath }`;
  return new Promise((resolve) => {
    const child = spawn('powershell', ['-NoProfile', '-STA', '-Command', ps]);
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString('utf-8')));
    child.on('close', () => resolve(out.trim() || null));
  });
}

const state = { running: false, phase: '', logs: [], result: null, child: null, stopRequested: false, progress: null };

/** 진행률: 분석 단계는 '분석한 페이지 / 전체 페이지', 테스트 단계는 '끝난 케이스 / 전체 케이스' */
function setProgress(p) {
  state.progress = p;
  broadcast('progress', p);
}

/** 생성기·테스트 출력에서 진행 상황을 읽는다. 진행 전용 줄([진행])은 로그에 남기지 않는다 */
function handleProgress(line) {
  let m = line.match(/^\[진행\] (\d+)\/(\d+) (\d+) (\d+)$/);
  if (m) {
    setProgress({ stage: 'test', done: +m[1], total: +m[2], passed: +m[3], failed: +m[4] });
    return true;
  }
  if ((m = line.match(/분석 대상 경로 총 (\d+)개/))) setProgress({ stage: 'analysis', done: 0, total: +m[1] });
  else if (/-> 시작 페이지 기능 \d+개/.test(line) && state.progress) setProgress({ ...state.progress, done: 1 });
  else if ((m = line.match(/-> \[(\d+)\/(\d+)\] /))) setProgress({ stage: 'analysis', done: +m[1] + 1, total: +m[2] + 1 });
  return false;
}

/** 실행 중인 자식 프로세스와 그 아래 브라우저·워커까지 모두 종료 */
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** 중지 버튼을 눌렀으면 다음 단계로 넘어가지 않는다 */
function checkStop() {
  if (state.stopRequested) throw new Error('사용자가 테스트를 중지했습니다.');
}
const clients = new Set();
let lastSeen = Date.now();

// ─────────────────────────────────────────────────────────────
// 실시간 로그 (SSE)
// ─────────────────────────────────────────────────────────────

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  clients.forEach((res) => res.write(payload));
}

// 이번 실행에서 꺼낸 비밀값 (로그에 나오면 **** 로 가린다)
const activeSecrets = new Set();

/** 비밀값을 꺼내 쓸 때는 반드시 이 함수로 (로그 가림 목록에 등록) */
function useSecret(id) {
  const value = id ? secrets.readSecret(id) : null;
  const collect = (v) => {
    if (typeof v === 'string') activeSecrets.add(v);
    else if (v && typeof v === 'object') Object.values(v).forEach(collect);
  };
  collect(value);
  return value;
}

function log(line) {
  const clean = maskSecrets(line, activeSecrets).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
  if (!clean.trim()) return;
  state.logs.push(clean);
  if (state.logs.length > 2000) state.logs.shift();
  broadcast('log', clean);
  // 실행 중이면 결과 폴더의 run.log 에도 전체 로그를 남긴다 (화면 로그는 최근 줄만 보관)
  if (state.logFile) {
    try {
      fs.appendFileSync(state.logFile, `${clean}\n`, 'utf-8');
    } catch {
      // 로그 파일 기록 실패는 실행에 영향 주지 않음
    }
  }
}

function setPhase(phase) {
  state.phase = phase;
  broadcast('phase', phase);
}

/**
 * 현재 런타임(개발: node, 설치된 앱: Electron 내장 node)으로 스크립트 실행.
 * ELECTRON_RUN_AS_NODE 는 Electron 실행 파일을 순수 node 로 동작시킨다 (일반 node 에서는 무시됨).
 */
function runNode(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: WORKSPACE,
      env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1', FORCE_COLOR: '0' },
      // macOS/Linux: 중지할 때 프로세스 그룹째 종료할 수 있도록 별도 그룹으로 실행
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    state.child = child;
    const pipe = (stream) => {
      let buf = '';
      stream.on('data', (chunk) => {
        buf += chunk.toString('utf-8');
        const lines = buf.split('\n');
        buf = lines.pop();
        lines.forEach((l) => handleProgress(l.replace(/\r$/, '')) || log(l));
      });
      stream.on('end', () => buf && log(buf));
    };
    pipe(child.stdout);
    pipe(child.stderr);
    child.on('close', (code) => {
      if (state.child === child) state.child = null;
      resolve(code);
    });
  });
}

// ─────────────────────────────────────────────────────────────
// 로그인: 사람이 직접 로그인한 상태(쿠키·저장소)를 사이트(host)별로 저장해 분석·테스트에 사용
// ─────────────────────────────────────────────────────────────

// 저장 파일: 암호화(<host>.json.enc). 암호화를 쓸 수 없는 환경(개발 모드 등)에서만 평문(<host>.json)
const hostFile = (url) => new URL(url).host.replace(/[^a-z0-9.-]/gi, '_');
const authPlainPath = (url) => path.join(AUTH_DIR, `${hostFile(url)}.json`);
const authEncPath = (url) => path.join(AUTH_DIR, `${hostFile(url)}.json.enc`);
const authFileOf = (url) => [authEncPath(url), authPlainPath(url)].find((p) => fs.existsSync(p)) || null;
const DAY = 24 * 60 * 60 * 1000;

function clearAuth(url) {
  fs.rmSync(authEncPath(url), { force: true });
  fs.rmSync(authPlainPath(url), { force: true });
}

function authInfo(url) {
  try {
    const base = { host: new URL(url).host, active: !!loginSession && loginSession.host === new URL(url).host, maxAgeDays: settings.authMaxAgeDays };
    const file = authFileOf(url);
    if (!file) return { ...base, saved: false };
    const savedAt = fs.statSync(file).mtimeMs;
    // 오래된 로그인은 자동 삭제 (설정: authMaxAgeDays, 기본 7일)
    if (settings.authMaxAgeDays > 0 && Date.now() - savedAt > settings.authMaxAgeDays * DAY) {
      clearAuth(url);
      log(`[로그인] ${base.host} 저장된 로그인이 ${settings.authMaxAgeDays}일이 지나 자동 삭제했습니다.`);
      return { ...base, saved: false, expired: true };
    }
    return { ...base, saved: true, savedAt, encrypted: file.endsWith('.enc') };
  } catch {
    return { saved: false, active: false };
  }
}

/** 저장된 로그인을 실행용 임시 파일로 꺼낸다 → { path, cleanup }. 실행이 끝나면 cleanup() */
function openAuth(url) {
  return openSealed(authEncPath(url), authPlainPath(url));
}

/** 시작 시: 예전 평문 로그인 파일을 암호화 파일로 옮기고 오래된 로그인 정리 */
function migrateAuthFiles() {
  // 앱이 비정상 종료돼 남은 로그인 임시 파일 정리
  try {
    const tmp = require('os').tmpdir();
    for (const f of fs.readdirSync(tmp)) if (/^qa-kc-(auth|login)-[0-9a-f]+\.json$/.test(f)) fs.rmSync(path.join(tmp, f), { force: true });
  } catch {
    // 임시 폴더를 읽을 수 없으면 건너뜀
  }
  if (!fs.existsSync(AUTH_DIR)) return;
  for (const f of fs.readdirSync(AUTH_DIR)) {
    const p = path.join(AUTH_DIR, f);
    if (f.endsWith('.json') && encryptionAvailable()) {
      sealFile(p, `${p}.enc`, p);
      log(`[로그인] 저장된 로그인 ${f} 을(를) 암호화했습니다.`);
    }
    if (/\.json(\.enc)?$/.test(f) && settings.authMaxAgeDays > 0 && fs.existsSync(p) && Date.now() - fs.statSync(p).mtimeMs > settings.authMaxAgeDays * DAY) {
      fs.rmSync(p, { force: true });
    }
  }
}

let loginSession = null; // { child, host, url, temp }

function startLogin(url) {
  if (loginSession) loginSession.child.kill();
  // 로그인 창은 임시 평문 파일에 저장 → 성공하면 메인 프로세스가 암호화해 보관하고 임시 파일은 지운다
  const temp = tempPath('login');
  const existing = openAuth(url);
  if (existing.path) fs.copyFileSync(existing.path, temp); // 이어서 로그인(만료 확인 · 재로그인)
  existing.cleanup();
  const child = spawn(process.execPath, [LOGIN_SCRIPT, url, temp], {
    cwd: WORKSPACE,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FORCE_COLOR: '0' },
  });
  const session = { child, host: new URL(url).host, url, temp };
  loginSession = session;
  const pipe = (stream) => stream.on('data', (d) => d.toString('utf-8').split(/\r?\n/).forEach(log));
  pipe(child.stdout);
  pipe(child.stderr);
  session.closed = new Promise((resolve) => child.on('close', (code) => {
    if (loginSession === session) loginSession = null;
    try {
      if (code === 0 && fs.existsSync(temp)) {
        const { encrypted } = sealFile(temp, authEncPath(url), authPlainPath(url));
        if (!encrypted) log('[로그인] 경고: 이 환경에서는 암호화를 쓸 수 없어 로그인 상태를 암호화하지 않고 저장했습니다 (개발 모드).');
      }
    } finally {
      fs.rmSync(temp, { force: true });
    }
    broadcast('login', authInfo(url));
    resolve(code);
  }));
  broadcast('login', authInfo(url));
}

/** URL 이 로그인 화면인지 확인 (헤드리스로 잠깐 열어봄) */
function checkLogin(url) {
  return new Promise((resolve) => {
    let out = '';
    const auth = openAuth(url);
    const child = spawn(process.execPath, [path.join(CODE_ROOT, 'scripts', 'login-check.js'), url, ...(auth.path ? [auth.path] : [])], {
      cwd: WORKSPACE,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child.stdout.on('data', (d) => (out += d.toString('utf-8')));
    child.on('close', () => {
      auth.cleanup();
      try {
        resolve(JSON.parse(out.trim().split(/\r?\n/).pop()));
      } catch {
        resolve({ error: '확인 실패' });
      }
    });
  });
}

// ─────────────────────────────────────────────────────────────
// Playwright JSON 결과 → 화면 표시용 요약
// ─────────────────────────────────────────────────────────────

const STATUS = { expected: 'passed', unexpected: 'failed', flaky: 'flaky', skipped: 'skipped' };

function summarizeReport(jsonPath) {
  if (!fs.existsSync(jsonPath)) return null;
  const report = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
  const groups = new Map();

  const walk = (suite, parents) => {
    const titles = suite.title ? [...parents, suite.title] : parents;
    (suite.specs || []).forEach((spec) => {
      spec.tests.forEach((t) => {
        const last = t.results[t.results.length - 1] || {};
        // 생성된 테스트의 checks() 기록: "항목|passed/failed/skipped/warning|상세"
        const checks = (last.annotations || t.annotations || [])
          .filter((a) => a.type === 'check')
          .map((a) => {
            const [name, status, ...detail] = (a.description || '').split('|');
            return { name, status, detail: detail.join('|') };
          });
        const group = titles.filter((s) => !s.endsWith('.ts')).join(' › ') || spec.file;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push({
          title: spec.title,
          browser: t.projectName,
          status: STATUS[t.status] || t.status,
          duration: last.duration || 0,
          checks,
          error: last.error ? (last.error.message || '').replace(/\x1b\[[0-9;]*m/g, '').split('\n').slice(0, 6).join('\n') : '',
        });
      });
    });
    (suite.suites || []).forEach((s) => walk(s, titles));
  };
  (report.suites || []).forEach((s) => walk(s, []));

  const all = [...groups.values()].flat();
  const count = (list, s) => list.filter((t) => t.status === s).length;
  const browsers = [...new Set(all.map((t) => t.browser))];

  // 같은 TC 가 브라우저마다 결과가 다르면 브라우저 호환성 문제 후보
  const browserDiffs = [];
  if (browsers.length > 1) {
    for (const [group, tests] of groups) {
      const byTitle = new Map();
      tests.forEach((t) => byTitle.set(t.title, [...(byTitle.get(t.title) || []), t]));
      for (const [title, runs] of byTitle) {
        const ok = runs.filter((r) => r.status === 'passed').map((r) => r.browser);
        const bad = runs.filter((r) => ['failed', 'flaky'].includes(r.status)).map((r) => r.browser);
        if (ok.length && bad.length) browserDiffs.push({ group, title, passedIn: ok, failedIn: bad });
      }
    }
  }

  return {
    total: all.length,
    passed: count(all, 'passed'),
    failed: count(all, 'failed'),
    flaky: count(all, 'flaky'),
    skipped: count(all, 'skipped'),
    browsers: browsers.map((b) => {
      const list = all.filter((t) => t.browser === b);
      return { name: b, total: list.length, passed: count(list, 'passed'), failed: count(list, 'failed'), flaky: count(list, 'flaky') };
    }),
    browserDiffs,
    groups: [...groups.entries()].map(([title, tests]) => ({ title, tests })),
  };
}

// ─────────────────────────────────────────────────────────────
// 작업 실행: (기획서 → TC) + (URL → 분석 → TC 생성 → 테스트 실행)
// ─────────────────────────────────────────────────────────────

/** 기획서/AI 분석 TC 마다 매핑 상태 + 실행 결과(브라우저별)를 붙인다 */
const SEVERITY = ['passed', 'skipped', 'flaky', 'failed'];
const BROWSER_LABEL = { chromium: 'Chrome', webkit: 'Safari', firefox: 'Firefox' };
// 화면 언어별 시간대 (날짜 · 시간 표시가 언어와 맞도록)
const LOCALE_TZ = { 'ko-KR': 'Asia/Seoul', 'en-US': 'America/New_York', 'ja-JP': 'Asia/Tokyo', 'zh-TW': 'Asia/Taipei', 'th-TH': 'Asia/Bangkok' };

function attachDocResults(doc, mappings, tests, group) {
  const runs = tests ? tests.groups.filter((g) => g.title.startsWith(`[${group}]`)).flatMap((g) => g.tests) : [];
  doc.testCases.forEach((tc) => {
    const m = mappings ? mappings.find((x) => x.tcId === tc.id) : null;
    const mine = runs.filter((t) => t.title.startsWith(`${tc.id} `));
    tc.mapping = m ? { status: m.status, reason: m.reason, conflict: m.observedConflict || '' } : null;
    if (!mine.length) {
      tc.execution = null;
      return;
    }
    // 가장 나쁜 결과를 대표 상태로 (한 브라우저라도 실패하면 실패)
    const worst = mine.reduce((a, b) => (SEVERITY.indexOf(b.status) > SEVERITY.indexOf(a.status) ? b : a));
    tc.execution = {
      status: worst.status,
      error: worst.error,
      byBrowser: Object.fromEntries(mine.map((r) => [r.browser, r.status])),
    };
  });

  const count = (fn) => doc.testCases.filter(fn).length;
  doc.coverage = {
    total: doc.testCases.length,
    automated: count((tc) => tc.mapping && tc.mapping.status === 'automated'),
    passed: count((tc) => tc.execution && tc.execution.status === 'passed'),
    failed: count((tc) => tc.execution && ['failed', 'flaky'].includes(tc.execution.status)),
    notFound: count((tc) => tc.mapping && tc.mapping.status === 'not_found'),
    manual: count((tc) => tc.mapping && tc.mapping.status === 'manual'),
    conflicts: count((tc) => tc.mapping && !!tc.mapping.conflict),
  };
}

/** 시나리오마다 실행 결과(브라우저 중 가장 나쁜 결과) · 실패한 단계를 붙이고 집계한다 */
function attachScenarioResults(sc, tests) {
  const runs = tests ? tests.groups.filter((g) => g.title === SCENARIO_GROUP).flatMap((g) => g.tests) : [];
  for (const it of sc.items) {
    const mine = runs.filter((t) => t.title === it.title);
    if (!mine.length) {
      it.execution = null;
      continue;
    }
    const worst = mine.reduce((a, b) => (SEVERITY.indexOf(b.status) > SEVERITY.indexOf(a.status) ? b : a));
    const failed = worst.checks.find((c) => c.status === 'failed');
    it.execution = {
      status: worst.status,
      failedAt: failed ? failed.name : null,
      error: failed ? failed.detail : worst.error,
      byBrowser: Object.fromEntries(mine.map((r) => [r.browser, r.status])),
    };
  }
  const count = (fn) => sc.items.filter(fn).length;
  sc.summary = {
    total: sc.items.length,
    passed: count((it) => it.execution && it.execution.status === 'passed'),
    failed: count((it) => it.execution && ['failed', 'flaky'].includes(it.execution.status)),
    blocked: count((it) => it.status === 'blocked'),
    invalid: count((it) => it.status === 'invalid'),
  };
}

// ── Dashboard: TC별 실행 결과 모으기 ────────────────────
const RUN_SEVERITY = ['passed', 'skipped', 'flaky', 'failed'];
const caseKey = (group, title) => `${group} › ${title}`;
let runIndexCache = { at: 0, dir: '', runs: [] };

/** 결과 폴더에서 TC 로 실행한 기록(summary.json)을 모은다 (10초 캐시) */
function setRunIndex() {
  if (runIndexCache.dir === settings.resultsDir && Date.now() - runIndexCache.at < 10000) return runIndexCache.runs;
  const runs = [];
  let names = [];
  try {
    names = fs.readdirSync(settings.resultsDir);
  } catch {}
  for (const name of names) {
    const file = path.join(settings.resultsDir, name, 'summary.json');
    let r;
    try {
      r = JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
      continue;
    }
    if (r.task !== 'runSet' || !r.tcSet || !r.tests) continue;
    // 같은 TC 를 여러 브라우저로 돌렸으면 가장 나쁜 결과
    const statuses = {};
    for (const g of r.tests.groups || []) {
      for (const t of g.tests || []) {
        const k = caseKey(g.title, t.title);
        if (!statuses[k] || RUN_SEVERITY.indexOf(t.status) > RUN_SEVERITY.indexOf(statuses[k])) statuses[k] = t.status;
      }
    }
    runs.push({ id: r.id, setId: r.tcSet.id, startedAt: r.startedAt, finishedAt: r.finishedAt, browsers: r.browsers, stopped: !!r.stopped, statuses });
  }
  runs.sort((a, b) => a.startedAt - b.startedAt);
  runIndexCache = { at: Date.now(), dir: settings.resultsDir, runs };
  return runs;
}

/** 'TC Run' 에서 '지난번 실패한 TC 만' 고르기용: 마지막 실행의 TC 별 결과 */
function lastResultsOf(setId) {
  const runs = setRunIndex().filter((r) => r.setId === setId);
  const last = runs[runs.length - 1];
  return last ? { runId: last.id, at: last.startedAt, statuses: last.statuses } : null;
}

/** Dashboard 데이터: 실행 목록(최근 30번) + TC 별 실행마다의 결과. 차트 · 고른 TC 거르기는 화면에서 */
function dashboardOf(setId) {
  const set = setId && tcSets.get(setId);
  if (!set) return { set: null, runs: [], cases: [] };
  const runs = setRunIndex().filter((r) => r.setId === set.id).slice(-30);
  const cases = [...set.tests, ...tcSets.docTests(set.id)].map((t) => {
    const k = caseKey(t.group, t.title);
    return { key: t.key, group: t.group, title: t.title, results: runs.map((r) => r.statuses[k] || null) };
  });
  return {
    set: { id: set.id, name: set.name, createdAt: set.createdAt, source: set.source, total: set.tests.length },
    runs: runs.map(({ statuses, ...r }) => r),
    cases,
  };
}

/** 주소의 origin 을 바꾼다: 역 TC 를 다른 환경(dev → staging 등)에서 돌릴 때. 테스트 코드 안의 주소 · 주소 정규식을 함께 바꿈 */
function rewriteOrigin(dir, from, to) {
  // 생성기와 같은 방식으로 정규식 이스케이프 ('/' 포함) — 테스트 코드의 주소 정규식이 그대로 바뀌도록
  const { escapeRegex: escRe } = require('../scripts/lib/codegen');
  const inJs = (x) => JSON.stringify(x).slice(1, -1);
  const pairs = [[from, to], [inJs(escRe(from)), inJs(escRe(to))]];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(spec\.ts|json)$/.test(e.name)) {
        let s = fs.readFileSync(p, 'utf-8');
        for (const [a, b] of pairs) s = s.split(a).join(b);
        fs.writeFileSync(p, s, 'utf-8');
      }
    }
  };
  walk(dir);
}

/**
 * TC Run 준비: 묶음의 역 TC 코드를 복사(테스트할 URL 이 다른 주소면 주소를 바꿔서)하고,
 * 고른 기획서 TC 는 테스트할 URL 화면과 짝지어 실행 코드를 만든다. 화면 분석 · 짝짓기 결과는 주소별로 묶음에 저장해 다음에 재사용.
 */
async function prepareSetRun({ set, runUrl, keys, doc, llm, loginEnv, config }) {
  tcSets.materialize(set.id, GENERATED_DIR);
  const all = !keys.length;
  const harness = all ? set.tests : set.tests.filter((t) => keys.includes(t.key));
  const docIds = doc ? (all ? doc.testCases.map((tc) => tc.id) : keys.filter((k) => k.startsWith('doc:')).map((k) => k.slice(4))) : [];
  const runOrigin = new URL(runUrl).origin;
  const srcOrigin = set.source.url ? new URL(set.source.url).origin : null;
  if (harness.length && srcOrigin && srcOrigin !== runOrigin) {
    rewriteOrigin(GENERATED_DIR, srcOrigin, runOrigin);
    log(`[TC Run] 역 TC 를 ${srcOrigin} 대신 ${runOrigin} 에서 실행합니다.`);
  }
  let mappings = null;
  const listed = [...harness.map((t) => t.key)];
  if (docIds.length) {
    const host = new URL(runUrl).host;
    // 1) 테스트할 URL 화면 분석 (묶음을 같은 주소로 작성했으면 그 분석, 전에 이 주소로 실행했으면 저장된 분석)
    let analysis = tcSets.extra(set.id, `analysis@${host}`);
    const ownAnalysis = path.join(GENERATED_DIR, 'analysis.json');
    if (!analysis && srcOrigin === runOrigin && fs.existsSync(ownAnalysis)) analysis = JSON.parse(fs.readFileSync(ownAnalysis, 'utf-8'));
    if (!analysis) {
      setPhase('테스트할 URL 화면 분석 중 (기획서 TC 와 짝짓기 위해)');
      log(`[TC Run] 기획서 TC 를 짝지을 화면을 분석합니다: ${runUrl} (처음 한 번, 이후 이 주소는 재사용)`);
      const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'qa-kc-analysis-'));
      try {
        const code = await runNode([GENERATOR, runUrl, `--scope=${(config.scope && config.scope.mode) === 'single' ? 'single' : 'all'}`], { QA_OUTPUT_DIR: tmp, QA_CACHE_DIR: path.join(USER_DIR, 'cache'), ...loginEnv });
        checkStop();
        if (code !== 0) throw new Error('테스트할 URL 화면 분석에 실패했습니다. 로그를 확인해주세요.');
        analysis = JSON.parse(fs.readFileSync(path.join(tmp, 'analysis.json'), 'utf-8'));
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
      tcSets.saveExtra(set.id, `analysis@${host}`, analysis);
    }
    if (!fs.existsSync(ownAnalysis)) fs.writeFileSync(ownAnalysis, JSON.stringify(analysis), 'utf-8');
    // 2) 기획서 TC ↔ 화면 요소 짝짓기 (주소별로 저장)
    mappings = tcSets.extra(set.id, `doc-mappings@${host}`);
    if (!mappings) {
      setPhase('기획서 TC 를 화면과 짝짓는 중');
      mappings = await mapDocToFeatures(doc, analysis, llm, (done, total) => log(`[매핑] ${done}/${total}건`));
      tcSets.saveExtra(set.id, `doc-mappings@${host}`, mappings);
    }
    const c = (st) => mappings.filter((m) => m.status === st).length;
    log(`[매핑] ${host}: 자동 실행 ${c('automated')}건 · 화면에서 못 찾음 ${c('not_found')}건 · 수동 확인 ${c('manual')}건`);
    writeDocSpecs({ doc, mappings, analysis, outDir: path.join(GENERATED_DIR, 'doc') });
    // 3) 고른 기획서 TC 의 테스트 이름 찾기
    const want = new Set(docIds);
    const docKeys = (await tcSets.listTests()).filter((t) => t.file.startsWith('doc/') && want.has(t.title.split(' ')[0])).map((t) => t.key);
    listed.push(...docKeys);
  }
  if (!listed.length) throw new Error('실행할 수 있는 TC 가 없습니다 (고른 기획서 TC 가 이 화면에서 짝지어지지 않았을 수 있습니다 — 결과의 매핑 상태를 확인하세요).');
  return { listFile: tcSets.writeTestList(GENERATED_DIR, listed), count: listed.length, mappings };
}

/**
 * 기획서를 몇 쪽씩 읽을지: GPU 없이 CPU 로만 도는 이 PC 의 Ollama 면 2쪽씩 (진행이 자주 보이고 메모리를 덜 써서 멈추지 않게), 아니면 6쪽씩.
 * settings.llmPagesPerBatch 로 직접 정할 수도 있다.
 */
async function llmForDocs(llm) {
  if (settings.llmPagesPerBatch) return { ...llm, pagesPerBatch: settings.llmPagesPerBatch };
  let cpuOnly = false;
  try {
    const u = new URL(llm.baseUrl);
    if (/^(127\.0\.0\.1|localhost)$/.test(u.hostname)) {
      // 이 PC 에 NVIDIA GPU 가 없으면 CPU 로 돈다
      cpuOnly = require('child_process').spawnSync('nvidia-smi', ['-L'], { windowsHide: true, timeout: 5000 }).status !== 0;
    }
  } catch {}
  if (cpuOnly) log('[기획서] 이 PC 의 사내 LLM 이 GPU 없이 CPU 로 돌아 2쪽씩 읽습니다 (GPU 서버면 6쪽씩 · 훨씬 빠름).');
  return { ...llm, pagesPerBatch: cpuOnly ? 2 : 6 };
}

/** 기획서 파일 · 링크 여러 개 → 하나씩 TC 작성(파일 TC 는 그대로 가져옴) → 합친 문서 (없으면 null) */
async function buildDoc({ files, links, url, llm, result }) {
  const docs = [];
  for (const f of files) {
    try {
      if (looksLikeTcFile(f)) {
        // 사용자 TC 파일(CSV · TSV): AI 로 새로 쓰지 않고 그대로 가져온다 → 화면과 짝지어 '내 TC 대비 자동화 현황'
        const d = importTcFile(f);
        log(`[TC 가져오기] ${f.name}: TC ${d.testCases.length}건 · 섹션 ${d.features.length}개`);
        docs.push({ name: f.name, doc: d });
      } else {
        setPhase(`기획서 읽고 TC 작성 중 (${f.name})`);
        log(`[기획서] ${f.name} 분석 중 (${llm.label} · ${llm.model})...`);
        const d = await generateDocTestCases(f, { url, llm: await llmForDocs(llm), onProgress: (m) => log(`[기획서] ${f.name}: ${m}`), onPages: (done, total) => setProgress({ stage: 'doc', done, total, label: f.name }) });
        log(`[기획서] ${f.name}: TC ${d.testCases.length}건 작성 완료`);
        docs.push({ name: f.name, doc: d });
      }
    } catch (e) {
      result.errors.push(`${f.name} 읽기 실패: ${e.message}`);
      log(`[기획서] ${f.name} 실패: ${e.message}`);
    }
    checkStop();
  }
  for (const link of links) {
    // 기획서 링크: 브라우저로 열어 화면 구간 캡처 + 글자 → 사내 LLM 이 TC 작성 (그 사이트에 저장된 로그인이 있으면 사용)
    setPhase(`기획서 링크 읽고 TC 작성 중 (${new URL(link).host})`);
    log(`[기획서 링크] ${link} 읽는 중 (${llm.label} · ${llm.model})...`);
    let linkAuth = null;
    try {
      if (authInfo(link).saved) {
        linkAuth = openAuth(link);
        log(`[기획서 링크] ${new URL(link).host} 에 저장된 로그인으로 엽니다.`);
      }
      const d = await generateLinkTestCases(link, { url, llm: await llmForDocs(llm), storageState: linkAuth && linkAuth.path, onProgress: (m) => log(`[기획서 링크] ${m}`), onPages: (done, total) => setProgress({ stage: 'doc', done, total, label: new URL(link).host }) });
      log(`[기획서 링크] TC ${d.testCases.length}건 작성 완료`);
      docs.push({ name: d.documentTitle || new URL(link).host, doc: d });
    } catch (e) {
      result.errors.push(`기획서 링크 읽기 실패 (${link}): ${e.message}`);
      log(`[기획서 링크] 실패: ${e.message}`);
    } finally {
      if (linkAuth) linkAuth.cleanup();
    }
    checkStop();
  }
  return mergeDocs(docs);
}

/** 문서 여러 개의 TC 를 하나로. 하나면 그대로. TC id 는 겹치지 않게 D1- · D2- 를 붙이고 근거에 문서 이름을 남긴다 */
function mergeDocs(docs) {
  if (!docs.length) return null;
  if (docs.length === 1) return docs[0].doc;
  const testCases = [];
  const features = [];
  const openQuestions = [];
  docs.forEach(({ name, doc }, i) => {
    (doc.testCases || []).forEach((tc, k) => testCases.push({ ...tc, id: `D${i + 1}-${tc.id || k + 1}`, source: tc.source && String(tc.source).includes(name) ? tc.source : [name, tc.source].filter(Boolean).join(' · ') }));
    for (const f of doc.features || []) if (!features.includes(f)) features.push(f);
    for (const q of doc.openQuestions || []) openQuestions.push(`[${name}] ${q}`);
  });
  return {
    documentTitle: docs.map((d) => d.doc.documentTitle || d.name).join(' + '),
    features, testCases, openQuestions,
    imported: docs.every((d) => d.doc.imported),
    sources: docs.map((d) => ({ name: d.name, count: (d.doc.testCases || []).length })),
  };
}

/** TC 작성 결과를 TC 로 저장 */
async function saveTcSet(config, result, { generated, plan, mappings, aiMappings }) {
  setPhase('TC 저장 중');
  const url = config.target.url;
  const files = config.spec.files || [];
  const links = config.spec.links || [];
  const fileName = files.map((f) => f.name).join(', ') || null;
  const link = links.join(', ') || null;
  const source = { type: files.length || links.length ? (url ? 'url+doc' : 'doc') : 'url', url: url || null, fileName, link, mode: config.mode };
  let casesHtml = null;
  try {
    if (plan || result.doc) casesHtml = buildCasesHtml({ plan, result });
  } catch (e) {
    log(`[경고] TC 보기 화면을 만들지 못했습니다: ${e.message}`);
  }
  const docName = files.length || links.length ? (result.doc && result.doc.documentTitle) || fileName || link : '';
  const fallbackName = url ? `${new URL(url).host}${docName ? ` + ${docName}` : ''}` : docName || result.id;
  const meta = await tcSets.create({
    id: result.id, name: config.name || fallbackName, source, config: storableConfig(config), appVersion: VERSION,
    generatedDir: generated ? GENERATED_DIR : null,
    extras: { doc: result.doc, docMappings: mappings, ai: result.ai, aiMappings, scenarios: result.scenarios, casesHtml },
  });
  // TC 보기 화면(cases.html)이 페이지 캡처를 상대 경로로 부른다
  const screens = path.join(GENERATED_DIR, 'screens');
  if (generated && fs.existsSync(screens)) fs.cpSync(screens, path.join(tcSets.dir, meta.id, 'screens'), { recursive: true });
  // 작성할 때 사이트 URL 이 있어 기획서 TC 를 이미 짝지었으면, 그 주소의 분석 · 짝짓기로 저장 (TC Run 에서 같은 주소면 재사용)
  if (url && mappings) {
    const host = new URL(url).host;
    tcSets.saveExtra(meta.id, `doc-mappings@${host}`, mappings);
    const an = path.join(GENERATED_DIR, 'analysis.json');
    if (fs.existsSync(an)) tcSets.saveExtra(meta.id, `analysis@${host}`, JSON.parse(fs.readFileSync(an, 'utf-8')));
  }
  meta.counts.doc = tcSets.docTests(meta.id).length;
  result.tcSet = { id: meta.id, name: meta.name, counts: meta.counts };
  log(`[TC 작성] TC "${meta.name}" 저장: 자동 실행 가능 ${meta.counts.runnable}건${meta.counts.doc ? ` · 기획서 TC ${meta.counts.doc}건` : ''}. 'TC 보기'에서 확인하고 'TC Run'에서 골라 실행하세요.`);
}

async function runJob(config) {
  const url = config.target.url;
  // 범위 'pages' · 'changes' 는 아직 실행기가 없으므로 전체 사이트로 처리
  const scope = config.scope.mode === 'single' ? 'single' : 'all';
  const { mode, useLogin, baselineRun } = config;
  const task = config.task || 'run';
  // TC Run: 저장된 TC (분석 · TC 작성 없이 그 테스트 코드에서 고른 것만 실행)
  const fromSet = task === 'runSet' ? tcSets.get(config.tcSetId) : null;
  const files = config.spec.files || [];
  const file = files[0] || null;
  const specLinks = config.spec.links || [];
  const browsers = config.runtime.browsers;
  const clickAll = config.safety.clickAll;
  const id = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const runDir = path.join(settings.resultsDir, id);
  fs.mkdirSync(runDir, { recursive: true });
  runDirs.set(id, runDir);
  state.logFile = path.join(runDir, 'run.log');
  activeSecrets.clear();
  // 이번 실행 설정 기록 (비밀값은 id 만, 기획서는 파일 이름만) · 사이트별 마지막 설정 저장
  fs.writeFileSync(path.join(runDir, 'run-config.json'), JSON.stringify(storableConfig(config), null, 2), 'utf-8');
  if (url) {
    try {
      projects.save(config);
    } catch (e) {
      log(`[경고] 실행 설정을 저장하지 못했습니다: ${e.message}`);
    }
  }

  state.running = true;
  state.stopRequested = false;
  // 중지할 때 사내 LLM 요청도 끊는다 (기획서 읽기 · 짝짓기 · AI 로 TC 작성)
  state.abort = new AbortController();
  state.progress = null;
  state.logs = [];
  state.result = null;
  broadcast('start', { id });

  const result = {
    id, url, scope, mode, browsers, runDir,
    fileName: files.map((f) => f.name).join(', ') || null,
    specLink: specLinks.join(', ') || null,
    startedAt: Date.now(),
    doc: null, ai: null, tests: null, reportUrl: null, errors: [],
    task, ...(fromSet ? { tcSet: { id: fromSet.id, name: fromSet.name } } : {}),
  };
  const llm = { ...currentLlm(), signal: state.abort && state.abort.signal };
  if (config.aiSkipped) log(`[사내 LLM] 서버에 연결할 수 없어 AI 기대 동작 TC 는 빼고, 사이트를 눌러 본 동작으로만 역 TC 를 만듭니다 (${config.aiSkipped}).`);
  let mappings = null;
  let plan = null; // 생성기 케이스 목록 (cases.json)
  const loginEnv = {};
  let authHandle = null; // 복호화한 로그인 임시 파일 (실행 끝에 삭제)
  let aiMappings = null;

  try {
    // 1) 기획서 → TC (TC Run 이면 묶음에 저장된 것을 그대로 쓴다)
    if (fromSet) {
      result.doc = tcSets.extra(fromSet.id, 'doc');
      mappings = tcSets.extra(fromSet.id, 'doc-mappings');
      result.ai = tcSets.extra(fromSet.id, 'ai');
      aiMappings = tcSets.extra(fromSet.id, 'ai-mappings');
      const sc = tcSets.extra(fromSet.id, 'scenarios');
      if (sc) result.scenarios = sc;
      log(`[TC Run] TC "${fromSet.name}" (${new Date(fromSet.createdAt).toLocaleString('ko-KR')} 작성)에서 고른 TC 를 실행합니다. 분석 · TC 작성은 하지 않습니다.`);
    } else if (files.length || specLinks.length) {
      // 기획서 파일 · 링크 여러 개: 하나씩 읽어 TC 를 쓰고 합친다 (TC 마다 어느 문서에서 나왔는지 남김)
      result.doc = await buildDoc({ files, links: specLinks, url, llm, result });
      checkStop();
    }

    if (url) {
      // 2) 사이트 분석 → 기능별 TC 생성.
      //    기획서가 있으면 기획서가 다루는 화면을 찾기 위해 범위와 관계없이 세부 페이지까지 분석한다.
      // 기획서로 TC 를 새로 쓴 경우는 기획서가 다루는 화면을 찾기 위해 세부 페이지까지, 가져온 TC 파일은 고른 범위를 따른다
      const crawlScope = result.doc && !result.doc.imported ? 'all' : scope;
      setPhase(crawlScope === 'all' ? '사이트 및 세부 페이지 분석 중' : '입력한 페이지 분석 중');
      // 저장된 로그인이 있고 사용하기로 했으면 분석·테스트 모두 로그인된 상태로 (데이터가 바뀌는 버튼은 누르지 않는 안전 모드)
      if (useLogin && authInfo(url).saved) {
        // 암호화된 로그인을 이번 실행 동안만 임시 파일로 꺼내 쓰고, 끝나면(중지 · 오류 포함) 지운다
        authHandle = openAuth(url);
        loginEnv.QA_STORAGE_STATE = authHandle.path;
        result.loggedIn = true;
        log(`[로그인] ${new URL(url).host} 저장된 로그인 상태로 테스트합니다 (안전 모드).`);
      }
      // 전체 동작 확인: 저장·등록·제출·삭제 등 데이터가 바뀌는 버튼도 실제로 누른다 (탈퇴·결제·송금·로그아웃 제외)
      if (clickAll) {
        result.clickAll = true;
        log('[동작 확인] 전체 동작 확인: 데이터가 바뀌는 버튼도 실제로 누릅니다 (탈퇴·결제·송금·로그아웃 제외).');
      }
      // 승인된 기준으로 테스트: 분석 없이 기준의 테스트 코드를 그대로 실행 (기대 결과 = 사람이 승인한 동작)
      const baseline = baselines.get(url, crawlScope);
      const useBaseline = !!(baselineRun && baseline && !result.doc && mode !== 'ai');
      if (baselineRun && !useBaseline) log('[기준] 승인된 기준이 없거나(기획서 · AI 테스트는 제외) 사용할 수 없어 새로 분석합니다.');
      let selection = null;
      if (fromSet) {
        setPhase('TC 준비 중');
        selection = await prepareSetRun({ set: fromSet, runUrl: url, keys: config.tests || [], doc: result.doc, llm, loginEnv, config });
        mappings = selection.mappings || mappings;
        log(`[TC Run] ${selection.count}건 실행 (${url})`);
        result.selected = selection.count;
      } else if (useBaseline) {
        setPhase('승인된 기준으로 테스트 준비 중');
        fs.rmSync(GENERATED_DIR, { recursive: true, force: true });
        fs.mkdirSync(GENERATED_DIR, { recursive: true });
        fs.cpSync(path.join(baseline.dir, 'specs'), GENERATED_DIR, { recursive: true });
        for (const f of ['analysis.json', 'cases.json']) if (fs.existsSync(path.join(baseline.dir, f))) fs.copyFileSync(path.join(baseline.dir, f), path.join(GENERATED_DIR, f));
        if (fs.existsSync(path.join(baseline.dir, 'screens'))) fs.cpSync(path.join(baseline.dir, 'screens'), path.join(GENERATED_DIR, 'screens'), { recursive: true });
        result.fromBaseline = { runId: baseline.runId, approvedAt: baseline.approvedAt, approvedBy: baseline.approvedBy };
        log(`[기준] ${new Date(baseline.approvedAt).toLocaleString('ko-KR')} 승인된 기준(${baseline.runId})의 테스트를 그대로 실행합니다. 분석은 생략합니다.`);
      } else {
        const genCode = await runNode([GENERATOR, url, `--scope=${crawlScope}`], {
          QA_OUTPUT_DIR: GENERATED_DIR,
          // 화면 구조가 그대로인 페이지는 이전 분석을 재사용 (분석 시간 단축)
          QA_CACHE_DIR: path.join(USER_DIR, 'cache'),
          ...loginEnv,
          ...(clickAll ? { QA_CLICK_ALL: '1' } : {}),
          // 화면 언어: 언어마다 다른 화면이 나오는 서비스가 있으므로 고를 수 있게 (비우면 이 PC 언어)
          ...(config.runtime.locale ? { LOCALE: config.runtime.locale, TIMEZONE: LOCALE_TZ[config.runtime.locale] } : {}),
          ...(config.runtime.xltLocales.length ? { XLT_LOCALES: config.runtime.xltLocales.join(',') } : {}),
          ...(config.scope.includeSubdomains ? { QA_INCLUDE_SUBDOMAINS: '1' } : {}),
        });
        checkStop();
        if (genCode !== 0) throw new Error('사이트 분석에 실패했습니다. 로그를 확인해주세요.');
        // 이 실행의 테스트 코드를 결과 폴더에 보관 → 나중에 "기준으로 승인"할 수 있게
        fs.mkdirSync(path.join(runDir, 'specs'), { recursive: true });
        for (const f of fs.readdirSync(GENERATED_DIR)) if (f.endsWith('.spec.ts')) fs.copyFileSync(path.join(GENERATED_DIR, f), path.join(runDir, 'specs', f));
        result.canApprove = true;
      }

      const analysisPath = path.join(GENERATED_DIR, 'analysis.json');
      const analysis = JSON.parse(fs.readFileSync(analysisPath, 'utf-8'));
      fs.copyFileSync(analysisPath, path.join(runDir, 'analysis.json'));
      // 커버리지: 찾은 클릭 요소 중 동작까지 확인한 비율과 테스트하지 못한 요소
      result.coverage = analysis.coverage || null;
      result.coveragePages = analysis.pages.filter((p) => p.coverage).map((p) => ({ path: p.path, ...p.coverage }));
      result.notices = analysis.notices || [];
      // 규칙 기반 오타 의심 (LLM 없이). 테스트 실패가 아니라 경고로 따로 보여준다
      result.typos = analysis.typos || [];
      // 전체 동작 확인으로 실제로 눌린 데이터 변경 버튼 (정리 · 확인용)
      result.dataActions = analysis.pages.flatMap((p) => (p.dataActions || []).map((a) => ({ page: p.path, ...a })));
      result.cachedPages = analysis.pages.filter((p) => p.cached).map((p) => p.path);

      // 변경 감지: 승인된 기준이 있으면 기준과, 없으면 같은 URL · 범위의 직전 실행과 비교
      if (!useBaseline && !fromSet) {
        let against = null;
        if (baseline) {
          against = { kind: 'baseline', label: `승인된 기준 (${new Date(baseline.approvedAt).toLocaleString('ko-KR')} · ${baseline.runId})`, analysis: JSON.parse(fs.readFileSync(path.join(baseline.dir, 'analysis.json'), 'utf-8')) };
        } else {
          const prevRun = findPreviousRun(settings.resultsDir, id, analysis.meta.startUrl, analysis.meta.scope);
          if (prevRun) against = { kind: 'previous', label: `직전 실행 ${prevRun.id} (기준 미승인)`, analysis: prevRun.analysis };
        }
        if (against) {
          result.changes = { prevId: against.label, against: against.kind, ...compareAnalysis(against.analysis, analysis) };
          fs.writeFileSync(path.join(runDir, 'changes.json'), JSON.stringify(result.changes, null, 2), 'utf-8');
          const s = result.changes.summary;
          log(`[변경 감지] ${against.label} 대비: 페이지 +${s.pagesAdded}/-${s.pagesRemoved} · 요소 +${s.elementsAdded}/-${s.elementsRemoved} · 동작 변경 ${s.actionsChanged} · 문구 +${s.textsAdded}/-${s.textsRemoved}`);
        }
      }

      // 케이스 목록(실행 전) → 결과 폴더의 cases.html. 테스트가 끝나면 같은 파일에 결과를 채운다
      const casesPath = path.join(GENERATED_DIR, 'cases.json');
      if (fs.existsSync(casesPath)) {
        plan = JSON.parse(fs.readFileSync(casesPath, 'utf-8'));
        fs.copyFileSync(casesPath, path.join(runDir, 'cases.json'));
        const screens = path.join(GENERATED_DIR, 'screens');
        if (fs.existsSync(screens)) fs.cpSync(screens, path.join(runDir, 'screens'), { recursive: true });
        fs.writeFileSync(path.join(runDir, 'cases.html'), buildCasesHtml({ plan, result }), 'utf-8');
        result.casesUrl = `/results/${id}/cases.html`;
        log(`[케이스 목록] ${path.join(runDir, 'cases.html')} (실행 전)`);
      }

      // 3) 기획서 TC ↔ 실제 화면 요소 매핑 → 기획서 기준 테스트 생성
      let docSpecCount = 0;
      if (result.doc && !fromSet) {
        setPhase('기획서 TC와 화면 요소 매핑 중');
        try {
          // AI 키가 없으면(가져온 TC 파일만 해당) 화면 요소 이름 · 문구 기준 규칙 매칭
          if (llm.ready) {
            mappings = await mapDocToFeatures(result.doc, analysis, llm, (done, total) => log(`[매핑] ${done}/${total}건`));
          } else {
            mappings = ruleMapTcs(result.doc, analysis);
            log('[매핑] AI 키가 없어 화면 요소 이름 · 문구가 같은 TC 만 규칙으로 짝지었습니다.');
          }
          fs.writeFileSync(path.join(runDir, 'doc-mappings.json'), JSON.stringify(mappings, null, 2), 'utf-8');
          docSpecCount = writeDocSpecs({ doc: result.doc, mappings, analysis, outDir: path.join(GENERATED_DIR, 'doc') });
          const c = (s) => mappings.filter((m) => m.status === s).length;
          log(`[매핑] 자동 실행 ${c('automated')}건 · 화면에서 못 찾음 ${c('not_found')}건 · 수동 확인 ${c('manual')}건`);
        } catch (e) {
          result.errors.push(`기획서 매핑 실패: ${e.message}`);
          log(`[매핑] 실패: ${e.message}`);
        }
        checkStop();
      }

      // 3-1) AI 테스트: 페이지 스크린샷 + 화면 요소 → AI 가 기대 동작 기준 TC 작성 + 화면 이슈 보고
      if (mode === 'ai' && !fromSet) {
        setPhase('AI가 화면을 분석하고 TC 작성 중');
        log(`[AI 분석] ${analysis.pages.length}개 페이지 분석 시작 (${llm.label} · ${llm.model})`);
        try {
          const ai = await analyzeSiteWithAi(analysis, GENERATED_DIR, llm, log);
          aiMappings = ai.mappings;
          result.ai = { doc: ai.doc, findings: ai.findings };
          fs.writeFileSync(path.join(runDir, 'ai-mappings.json'), JSON.stringify(aiMappings, null, 2), 'utf-8');
          writeDocSpecs({ doc: ai.doc, mappings: aiMappings, analysis, outDir: path.join(GENERATED_DIR, 'ai'), group: 'AI 분석', fileName: 'ai-testcases.spec.ts' });
        } catch (e) {
          result.errors.push(`AI 분석 실패: ${e.message}`);
          log(`[AI 분석] 실패: ${e.message}`);
        }
        checkStop();
      }

      // 3-2) 시나리오: 이 사이트의 시나리오 폴더에 있는 사용자 흐름 JSON → 테스트 (기대값 = 사람이 쓴 값)
      const docOnly = !fromSet && scope === 'single' && result.doc && docSpecCount > 0;
      if (fromSet) {
        // 시나리오 테스트는 묶음에 이미 들어 있다
      } else if (!docOnly) {
        const dir = scenarioDirOf(url);
        try {
          const items = prepareScenarios({
            dir,
            baseUrl: url,
            envType: config.target.envType,
            outDir: path.join(GENERATED_DIR, 'scenario'),
            env: analysis.meta ? { viewport: analysis.meta.viewport, locale: analysis.meta.locale, timezone: analysis.meta.timezone } : null,
          });
          if (items.length) {
            result.scenarios = { dir, items };
            const c = (s) => items.filter((it) => it.status === s).length;
            log(`[시나리오] ${dir}: ${items.length}개 · 실행 ${c('ready')} · 안전 규칙으로 제외 ${c('blocked')} · 형식 오류 ${c('invalid')}`);
            for (const it of items.filter((x) => x.status !== 'ready')) log(`[시나리오] ${it.title} (${it.file}) 제외: ${it.reason}`);
          }
        } catch (e) {
          result.errors.push(`시나리오 준비 실패: ${e.message}`);
          log(`[시나리오] 실패: ${e.message}`);
        }
      } else {
        fs.rmSync(path.join(GENERATED_DIR, 'scenario'), { recursive: true, force: true });
      }

      // 4) 실행. '입력한(첨부한) 사이트(PDF)만' + 기획서면 기획서 기반 테스트만 실행. TC 작성(generate)은 여기서 멈추고 묶음으로 저장
      if (task !== 'generate') {
      setPhase(`${docOnly ? '기획서 기반 테스트' : '생성된 테스트'} 실행 중 (${browsers.map((b) => BROWSER_LABEL[b]).join(', ')})`);
      const reportDir = path.join(runDir, 'report');
      await runNode([PLAYWRIGHT_CLI, 'test', '--config', PLAYWRIGHT_CONFIG, `--reporter=list,html,json,${PROGRESS_REPORTER}`, ...(selection ? ['--test-list', selection.listFile] : [])], {
        QA_TEST_SUBDIR: docOnly ? 'doc' : '',
        QA_BROWSERS: browsers.join(','),
        PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(runDir, 'results.json'),
        PLAYWRIGHT_HTML_OUTPUT_DIR: reportDir,
        PLAYWRIGHT_HTML_REPORT: reportDir,
        PLAYWRIGHT_HTML_OPEN: 'never',
        ...loginEnv,
      });
      checkStop();
      result.tests = summarizeReport(path.join(runDir, 'results.json'));
      if (!result.tests) throw new Error('테스트 결과를 찾을 수 없습니다.');
      result.reportUrl = `/results/${id}/report/index.html`;
      }
    }
    // TC 작성: 실행하지 않고 TC 로 저장 ('TC 보기'에서 보고 'TC Run'에서 골라 실행)
    // 만든 것이 없으면(기획서 읽기 실패 · URL 없음) 빈 묶음을 남기지 않는다
    if (task === 'generate' && (url || (result.doc && (result.doc.testCases || []).length))) await saveTcSet(config, result, { generated: !!url, plan, mappings, aiMappings });
    else if (task === 'generate') log('[TC 작성] 만든 TC 가 없어 TC 를 저장하지 않았습니다.');
  } catch (e) {
    result.errors.push(e.message);
    if (state.stopRequested) result.stopped = true;
    log(`${state.stopRequested ? '[중지]' : '[오류]'} ${e.message}`);
  } finally {
    if (result.ai) {
      attachDocResults(result.ai.doc, aiMappings, result.tests, 'AI 분석');
      fs.writeFileSync(path.join(runDir, 'ai-testcases.json'), JSON.stringify(result.ai, null, 2), 'utf-8');
      fs.writeFileSync(path.join(runDir, 'ai-testcases.csv'), toCsv(result.ai.doc), 'utf-8');
      result.ai.csvUrl = `/results/${id}/ai-testcases.csv`;
    }
    if (result.doc) {
      attachDocResults(result.doc, mappings, result.tests, '기획서');
      fs.writeFileSync(path.join(runDir, 'doc-testcases.json'), JSON.stringify(result.doc, null, 2), 'utf-8');
      fs.writeFileSync(path.join(runDir, 'doc-testcases.csv'), toCsv(result.doc), 'utf-8');
      result.docCsvUrl = `/results/${id}/doc-testcases.csv`;
    }
    if (result.scenarios) attachScenarioResults(result.scenarios, result.tests);
    result.finishedAt = Date.now();
    if (plan || result.tests) {
      // 실행 결과를 채운 케이스 보기 페이지 (기획서·AI 테스트 결과도 같은 파일 아래쪽에 포함)
      try {
        fs.writeFileSync(path.join(runDir, 'cases.html'), buildCasesHtml({ plan, result }), 'utf-8');
        result.casesUrl = `/results/${id}/cases.html`;
      } catch (e) {
        log(`[경고] cases.html 생성 실패: ${e.message}`);
      }
    }
    // 지금 이 URL · 범위의 승인된 기준 (결과 화면의 '기준 승인' 상태 표시용)
    if (url) {
      const b = baselines.get(url, result.doc ? 'all' : scope);
      result.baseline = b ? { runId: b.runId, approvedAt: b.approvedAt, approvedBy: b.approvedBy, appVersion: b.appVersion } : null;
    }
    fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(result, null, 2), 'utf-8');
    runIndexCache.at = 0;
    state.running = false;
    state.logFile = null;
    if (authHandle) authHandle.cleanup();
    activeSecrets.clear();
    state.result = result;
    setPhase('');
    broadcast('done', result);
    lastSeen = Date.now();
  }
}

// ─────────────────────────────────────────────────────────────
// HTTP
// ─────────────────────────────────────────────────────────────

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webm': 'video/webm',
  '.zip': 'application/zip',
  '.ico': 'image/x-icon',
};

function sendFile(res, baseDir, relPath) {
  const filePath = path.normalize(path.join(baseDir, decodeURIComponent(relPath)));
  if (!filePath.startsWith(baseDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404).end('Not found');
    return;
  }
  const headers = { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream' };
  if (filePath.endsWith('.csv')) headers['Content-Disposition'] = `attachment; filename="${path.basename(filePath)}"`;
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

function readJson(req, limit = 220 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('첨부 파일이 너무 큽니다 (파일당 40MB · 모두 합쳐 150MB 까지).'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}'));
      } catch (e) {
        reject(e);
      }
    });
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/** API Key 는 settings.json 이 아닌 .env 에만 저장 (공급자별) */
function saveApiKey(envKey, key) {
  const lines = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf-8').split(/\r?\n/) : [];
  const rest = lines.filter((l) => l && !l.startsWith(`${envKey}=`));
  fs.mkdirSync(path.dirname(ENV_PATH), { recursive: true });
  fs.writeFileSync(ENV_PATH, [...rest, `${envKey}=${key}`].join('\n') + '\n', 'utf-8');
  process.env[envKey] = key;
}

// ── 원격 접속 (Cloudflare 터널 등으로 이 PC 의 화면을 다른 사람이 브라우저로 쓸 때) ─────────
// 이 PC(127.0.0.1)가 아닌 주소로 들어온 요청은 접속 키가 있어야 한다. 키는 링크(?key=…)로 한 번 받으면 쿠키로 기억.
// 이 PC 에 창 · 대화상자를 띄우는 기능(폴더 선택 · 로그인 창 등)과 설정 · 비밀값 변경은 원격에서 막는다.
const crypto = require('crypto');
const REMOTE_BLOCKED = ['/api/share', '/api/results-dir', '/api/open-folder', '/api/login/start', '/api/login/done', '/api/login/cancel', '/api/scenarios/open', '/api/settings', '/api/secrets'];
const isRemote = (req) => !!req.headers['cf-connecting-ip'] || !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.headers.host || '');
function remoteKey() {
  if (!settings.remoteKey) {
    settings.remoteKey = crypto.randomBytes(18).toString('base64url');
    saveSettings();
  }
  return settings.remoteKey;
}
const sameSecret = (a, b) => !!a && !!b && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** 원격 요청이 들어와도 되는지. 아니면 응답(401 · 키를 쿠키로 바꾸는 이동)을 보내고 false */
function remoteAllowed(req, res) {
  const key = remoteKey();
  const cookie = (req.headers.cookie || '').split(/;\s*/).map((c) => c.split('=')).find(([k]) => k === 'qa_key');
  if (cookie && sameSecret(decodeURIComponent(cookie[1] || ''), key)) return true;
  const u = new URL(req.url, 'http://x');
  if (sameSecret(u.searchParams.get('key') || '', key)) {
    u.searchParams.delete('key');
    res.writeHead(302, { 'Set-Cookie': `qa_key=${encodeURIComponent(key)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`, Location: u.pathname + u.search });
    res.end();
    return false;
  }
  res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><meta charset="utf-8"><title>접속 키 필요</title><p style="font-family:sans-serif;padding:40px">QA_Automation_KC: 접속 키가 들어 있는 링크로 열어주세요.</p>');
  return false;
}

// ── 도메인으로 공유: Cloudflare 임시 터널(trycloudflare.com)로 이 PC 의 화면을 다른 사람 브라우저에 연다 ──
// 계정 없이 쓰는 임시 주소라 켤 때마다 주소가 바뀐다. 접속 키가 붙은 링크로만 열린다 (remoteAllowed).
let share = null; // { child, url, startedAt }
function cloudflaredExe() {
  const c = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'cloudflared', 'cloudflared.exe'),
    path.join(process.env.ProgramFiles || '', 'cloudflared', 'cloudflared.exe'),
    '/opt/homebrew/bin/cloudflared',
    '/usr/local/bin/cloudflared',
  ];
  return c.find((p) => p && fs.existsSync(p)) || 'cloudflared';
}
const shareView = () => (share && share.url ? { on: true, url: share.url, link: `${share.url}/?key=${encodeURIComponent(remoteKey())}`, startedAt: share.startedAt } : { on: false });
function startShare() {
  if (share && share.url) return Promise.resolve(shareView());
  return new Promise((resolve, reject) => {
    const port = server.address().port;
    // 고정 주소: settings.json 의 namedTunnel { name, host } (cloudflared tunnel login · create · route dns 로 만든 터널)
    // 없으면 계정 없이 쓰는 임시 주소(trycloudflare.com, 켤 때마다 바뀜)
    const named = settings.namedTunnel && settings.namedTunnel.name && settings.namedTunnel.host ? settings.namedTunnel : null;
    const args = named
      ? ['tunnel', '--no-autoupdate', 'run', '--url', `http://127.0.0.1:${port}`, named.name]
      : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];
    const child = spawn(cloudflaredExe(), args, { windowsHide: true });
    share = { child, url: null, startedAt: Date.now() };
    const timer = setTimeout(() => { stopShare(); reject(new Error('Cloudflare 주소를 30초 안에 받지 못했습니다. 인터넷 연결을 확인해주세요.')); }, 30000);
    const onData = (d) => {
      const text = String(d);
      const m = named ? (/Registered tunnel connection/i.test(text) ? [`https://${named.host}`] : null) : text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && share && !share.url) {
        share.url = m[0];
        clearTimeout(timer);
        log(`[공유] ${share.url} 로 이 화면을 열었습니다 (접속 키가 있는 링크로만 접속).`);
        resolve(shareView());
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => { clearTimeout(timer); share = null; reject(new Error(e.code === 'ENOENT' ? 'cloudflared 가 설치되어 있지 않습니다 (winget install Cloudflare.cloudflared).' : e.message)); });
    child.on('exit', () => { if (share && share.child === child) { if (share.url) log('[공유] 끝났습니다.'); share = null; } });
  });
}
function stopShare() {
  if (share) killTree(share.child);
  share = null;
}
process.on('exit', stopShare);

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, APP_URL);
  lastSeen = Date.now();

  try {
    const remote = isRemote(req);
    if (remote) {
      if (!remoteAllowed(req, res)) return;
      if (REMOTE_BLOCKED.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return json(res, 403, { error: '원격 화면에서는 쓸 수 없는 기능입니다 (서버 PC 에서 해주세요).' });
    }
    if (req.method === 'GET' && pathname === '/') return sendFile(res, PUBLIC_DIR, 'index.html');
    if (req.method === 'GET' && pathname.startsWith('/static/')) return sendFile(res, PUBLIC_DIR, pathname.slice(8));
    // TC: 목록 · 상세(실행 가능한 TC 목록) · 이름 바꾸기 · 삭제 · TC 보기 화면
    if (req.method === 'GET' && pathname === '/api/tcsets') return json(res, 200, { sets: tcSets.list() });
    if (pathname.startsWith('/api/tcsets/')) {
      const [sid, action] = pathname.slice('/api/tcsets/'.length).split('/');
      const set = tcSets.get(sid);
      if (!set) return json(res, 404, { error: 'TC 를 찾을 수 없습니다.' });
      if (req.method === 'GET' && !action) {
        const { dir, ...meta } = set;
        return json(res, 200, { ...meta, docTests: tcSets.docTests(set.id), lastResults: lastResultsOf(set.id) });
      }
      if (req.method === 'POST' && action === 'rename') return json(res, 200, { name: tcSets.rename(sid, (await readJson(req)).name) });
      if (req.method === 'POST' && action === 'delete') {
        if (state.running) return json(res, 409, { error: '실행 중에는 삭제할 수 없습니다.' });
        tcSets.remove(sid);
        log(`[TC] "${set.name}" 삭제`);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: '알 수 없는 작업' });
    }
    if (req.method === 'GET' && pathname.startsWith('/tcsets/')) {
      const [sid, ...rest] = pathname.slice('/tcsets/'.length).split('/');
      const set = tcSets.get(sid);
      if (!set || !rest.length || rest[0] === 'generated') return json(res, 404, { error: 'not found' });
      return sendFile(res, set.dir, rest.join('/'));
    }
    if (req.method === 'GET' && pathname === '/api/dashboard') {
      const sid = new URL(req.url, APP_URL).searchParams.get('set');
      return json(res, 200, dashboardOf(sid));
    }
    // Work Flow 탭(동작 흐름 설명서) · 설명서 PDF · Update Log 탭(버전 이력)
    if (req.method === 'GET' && pathname === '/docs/workflow') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(require('../scripts/lib/doc-render').renderDoc());
    }
    if (req.method === 'GET' && pathname === '/docs/workflow.pdf') {
      const pdf = fs.readdirSync(path.join(CODE_ROOT, 'docs')).find((n) => /_동작흐름\.pdf$/.test(n));
      if (!pdf) return json(res, 404, { error: '설명서 PDF 가 아직 없습니다 (npm run doc).' });
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(pdf)}` });
      return fs.createReadStream(path.join(CODE_ROOT, 'docs', pdf)).pipe(res);
    }
    if (req.method === 'GET' && pathname === '/api/changelog') {
      const d = require('../scripts/lib/doc-render');
      return json(res, 200, { version: d.versionInfo().version, entries: d.changelog(), tags: d.deployTags() });
    }
    if (req.method === 'GET' && pathname.startsWith('/results/')) {
      const { base, rel } = resolveResultFile(pathname.slice(9));
      return sendFile(res, base, rel);
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      return json(res, 200, {
        name: APP_NAME,
        version: VERSION,
        running: state.running,
        phase: state.phase,
        progress: state.progress,
        logs: state.logs.slice(-300),
        result: state.result,
        hasApiKey: currentLlm().ready,
        llm: llmSettingsView(),
        resultsDir: settings.resultsDir,
        remote,
      });
    }

    if (req.method === 'POST' && pathname === '/api/results-dir') {
      const body = await readJson(req);
      let dir = body.dir;
      if (body.pick) dir = await hooks.pickFolder(settings.resultsDir);
      if (!dir) return json(res, 200, { resultsDir: settings.resultsDir, changed: false });
      try {
        setResultsDir(dir);
      } catch (e) {
        return json(res, 400, { error: `폴더를 사용할 수 없습니다: ${e.message}` });
      }
      return json(res, 200, { resultsDir: settings.resultsDir, changed: true });
    }

    if (req.method === 'POST' && pathname === '/api/open-folder') {
      const body = await readJson(req);
      const dir = body.id ? runDirs.get(body.id) || path.join(settings.resultsDir, body.id) : settings.resultsDir;
      fs.mkdirSync(dir, { recursive: true });
      hooks.openPath(dir);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/heartbeat') return json(res, 200, { ok: true });

    // 도메인으로 공유 (이 PC 에서만)
    if (req.method === 'GET' && pathname === '/api/share') return json(res, 200, shareView());
    if (req.method === 'POST' && pathname === '/api/share/start') {
      try {
        return json(res, 200, await startShare());
      } catch (e) {
        return json(res, 500, { error: e.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/share/stop') {
      stopShare();
      return json(res, 200, shareView());
    }
    if (req.method === 'POST' && pathname === '/api/share/new-key') {
      settings.remoteKey = crypto.randomBytes(18).toString('base64url');
      saveSettings();
      return json(res, 200, shareView());
    }

    if (req.method === 'POST' && pathname === '/api/settings') {
      // { provider, apiKey?, model?, baseUrl? } - provider 를 선택 공급자로 지정하고 키/모델/서버 주소 저장
      const body = await readJson(req);
      const provider = PROVIDERS[body.provider] ? body.provider : currentLlm().provider;
      if (typeof body.baseUrl === 'string' && PROVIDERS[provider].local) {
        const v = body.baseUrl.trim().replace(/\/+$/, '');
        if (v && !/^https?:\/\/\S+$/i.test(v)) return json(res, 400, { error: '서버 주소는 http:// 또는 https:// 로 시작해야 합니다. (예: http://127.0.0.1:11434/v1)' });
        settings.llmBaseUrls = { ...(settings.llmBaseUrls || {}), [provider]: v };
      }
      settings.llmProvider = provider;
      if (typeof body.apiKey === 'string' && body.apiKey.trim()) saveApiKey(PROVIDERS[provider].envKey, body.apiKey.trim());
      if (typeof body.model === 'string') settings.llmModels[provider] = body.model.trim();
      saveSettings();
      return json(res, 200, { hasApiKey: currentLlm().ready, llm: llmSettingsView() });
    }

    // 사내 LLM 연결 확인: 서버가 응답하는지 · 고른 모델이 서버에 있는지
    if (req.method === 'POST' && pathname === '/api/llm/check') {
      const llm = currentLlm();
      if (!llm.local) return json(res, 400, { error: '사내 LLM 을 선택한 경우에만 확인할 수 있습니다.' });
      return json(res, 200, await checkLocal({ baseUrl: llm.baseUrl, apiKey: llm.apiKey, model: llm.model }));
    }

    // 승인된 기준선: 조회 · 승인 · 해제
    if (pathname === '/api/baseline' && req.method === 'GET') {
      const q = new URL(req.url, 'http://x').searchParams;
      const b = q.get('url') ? baselines.get(q.get('url'), q.get('scope') === 'single' ? 'single' : 'all') : null;
      return json(res, 200, b ? { exists: true, runId: b.runId, approvedAt: b.approvedAt, approvedBy: b.approvedBy, appVersion: b.appVersion, pages: b.pages } : { exists: false });
    }
    if (pathname === '/api/baseline/approve' && req.method === 'POST') {
      const body = await readJson(req);
      const dir = runDirs.get(body.id) || path.join(settings.resultsDir, String(body.id || '').replace(/[^\w-]/g, ''));
      if (!fs.existsSync(path.join(dir, 'analysis.json'))) return json(res, 400, { error: '이 실행 결과에는 분석 결과가 없어 기준으로 승인할 수 없습니다.' });
      try {
        const info = baselines.approve(dir, body.id);
        log(`[기준] ${info.startUrl} (${info.scope === 'all' ? '세부 사이트 모두' : '입력한 페이지만'}) 기준을 ${body.id} 결과로 승인했습니다.`);
        if (state.result && state.result.id === body.id) state.result.baseline = { runId: info.runId, approvedAt: info.approvedAt, approvedBy: info.approvedBy, appVersion: info.appVersion };
        return json(res, 200, { ok: true, runId: info.runId, approvedAt: info.approvedAt, approvedBy: info.approvedBy, previous: info.history.length });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }
    if (pathname === '/api/baseline/clear' && req.method === 'POST') {
      const body = await readJson(req);
      baselines.clear(body.url, body.scope === 'single' ? 'single' : 'all');
      return json(res, 200, { exists: false });
    }

    if (pathname.startsWith('/api/login')) {
      const body = req.method === 'POST' ? await readJson(req) : {};
      const target = body.url || new URL(req.url, 'http://x').searchParams.get('url') || (loginSession && loginSession.url);
      try {
        if (!target || !/^https?:$/.test(new URL(target).protocol)) throw new Error();
      } catch {
        return json(res, 400, { error: '올바른 URL을 먼저 입력해주세요.' });
      }
      if (req.method === 'GET' && pathname === '/api/login') return json(res, 200, authInfo(target));
      if (req.method === 'POST' && pathname === '/api/login/check') return json(res, 200, { ...(await checkLogin(target)), ...authInfo(target) });
      if (req.method === 'POST' && pathname === '/api/login/start') {
        if (state.running) return json(res, 409, { error: '테스트 실행 중에는 로그인 창을 열 수 없습니다.' });
        startLogin(target);
        return json(res, 200, authInfo(target));
      }
      if (req.method === 'POST' && pathname === '/api/login/done') {
        if (!loginSession) return json(res, 400, { error: '열려 있는 로그인 창이 없습니다.' });
        const session = loginSession;
        session.child.stdin.write('save' + String.fromCharCode(10));
        const code = await session.closed;
        if (code !== 0) return json(res, 500, { error: '로그인 상태를 저장하지 못했습니다. 로그를 확인해주세요.' });
        return json(res, 200, authInfo(target));
      }
      if (req.method === 'POST' && pathname === '/api/login/cancel') {
        if (loginSession) loginSession.child.kill();
        return json(res, 200, authInfo(target));
      }
      if (req.method === 'POST' && pathname === '/api/login/clear') {
        clearAuth(target);
        return json(res, 200, authInfo(target));
      }
    }

    if (req.method === 'POST' && pathname === '/api/stop') {
      if (!state.running) return json(res, 400, { error: '실행 중인 테스트가 없습니다.' });
      state.stopRequested = true;
      if (state.abort) state.abort.abort();
      setPhase('중지하는 중…');
      log('[중지] 사용자가 중지를 요청했습니다. 실행 중인 분석·테스트와 브라우저를 종료합니다.');
      killTree(state.child);
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/run') {
      if (state.running) return json(res, 409, { error: '이미 실행 중인 작업이 있습니다.' });
      // 새 구조(runConfig)와 예전 구조(url · scope · browsers …) 모두 받는다
      const config = normalizeRunConfig(await readJson(req));
      // TC Run: 묶음에 저장된 대상 주소 · 범위로 실행 (기획서 · AI 는 다시 쓰지 않음)
      if (config.task === 'runSet') {
        const set = config.tcSetId && tcSets.get(config.tcSetId);
        if (!set) return json(res, 400, { error: 'TC 를 찾을 수 없습니다. TC 보기에서 다시 골라주세요.' });
        // 테스트할 URL: TC Run 에서 넣은 주소 → 없으면 역 TC 를 만든 주소
        const runUrl = config.target.url || set.source.url;
        if (!runUrl) return json(res, 400, { error: '테스트할 URL 을 넣어주세요 (이 TC 는 기획서로만 작성되어 기본 주소가 없습니다).' });
        const hasDoc = tcSets.docTests(set.id).length > 0;
        if (!set.tests.length && !hasDoc) return json(res, 400, { error: '이 TC 에는 실행할 TC 가 없습니다.' });
        const saved = set.config || {};
        config.target.url = runUrl;
        // 기획서 TC 를 처음 보는 주소에서 돌리면 사내 LLM 으로 화면과 짝지어야 한다
        const docPicked = config.tests.length ? config.tests.some((k) => k.startsWith('doc:')) : hasDoc;
        try {
          config.runNeedsLlm = docPicked && !tcSets.extra(set.id, `doc-mappings@${new URL(runUrl).host}`);
        } catch {
          return json(res, 400, { error: '테스트할 URL 형식이 올바르지 않습니다. (예: https://example.com)' });
        }
        config.scope = { ...config.scope, ...(saved.scope || {}) };
        config.mode = 'basic';
        config.spec = { file: null, files: [], link: '', links: [] };
      }
      const url = config.target.url;
      const { mode } = config;
      const files = config.spec.files || [];
      const file = files[0] || null;
      if (mode === 'ai' && !url) return json(res, 400, { error: 'AI 테스트는 URL이 필요합니다.' });
      // 사용자 TC 파일(CSV)은 AI 없이도 규칙 매칭으로 실행할 수 있다
      const specLinks = config.spec.links || [];
      for (const l of specLinks) {
        try {
          if (!/^https?:$/.test(new URL(l).protocol)) throw new Error();
        } catch {
          return json(res, 400, { error: `기획서 링크가 올바른 주소가 아닙니다: ${l} (예: https://wiki.example.com/page)` });
        }
      }
      const needsLlm = mode === 'ai' || specLinks.length > 0 || files.some((f) => !looksLikeTcFile(f)) || !!config.runNeedsLlm;
      if (needsLlm && !currentLlm().ready) {
        return json(res, 400, { error: currentLlm().local ? `${currentLlm().label} 서버 주소가 필요합니다. 상단 'AI 설정'에서 입력해주세요.` : `${currentLlm().label} API Key가 필요합니다. 상단 'AI 설정'에서 입력해주세요.` });
      }
      // 사내 LLM 이 필요한 실행이면 시작 전에 연결부터 확인 (분석을 다 하고 나서 실패하지 않도록)
      if (needsLlm && currentLlm().local) {
        const llm = currentLlm();
        const check = await checkLocal({ baseUrl: llm.baseUrl, apiKey: llm.apiKey, model: llm.model });
        // 역 TC 만 있으면 AI 없이도 만들 수 있다: 사내 LLM 이 안 되면 AI 기대 동작 TC 만 빼고 진행
        const onlySite = mode === 'ai' && !specLinks.length && !files.some((f) => !looksLikeTcFile(f)) && !config.runNeedsLlm;
        if (!check.ok && onlySite) {
          config.mode = 'basic';
          config.aiSkipped = check.message;
        } else if (!check.ok) {
          const how = !check.models.length
            ? `사내 LLM 서버(${llm.baseUrl})에 연결할 수 없습니다. 상단 'AI 설정'에서 서버 주소를 확인하거나, 서버(Ollama)가 켜져 있는지 확인해주세요.`
            : `${check.message}. AI 설정의 모델 이름을 서버에 있는 것으로 바꿔주세요.`;
          return json(res, 400, { error: how });
        }
      }
      if (!url && !files.length && !specLinks.length) return json(res, 400, { error: '기획서 첨부 · 기획서 링크 · 역 TC(사이트 URL) 중 하나 이상을 넣어주세요.' });
      const missing = secretRefsOf(config).filter((ref) => secrets.readSecret(ref) === null);
      if (missing.length) return json(res, 400, { error: `저장된 비밀값을 찾을 수 없습니다 (${missing.join(', ')}). 다시 입력해주세요.` });
      if (url) {
        try {
          if (!/^https?:$/.test(new URL(url).protocol)) throw new Error();
        } catch {
          return json(res, 400, { error: '올바른 URL 형식이 아닙니다. (예: https://example.com)' });
        }
      }
      if (loginSession) return json(res, 409, { error: '로그인 창이 열려 있습니다. 로그인을 끝내고 "로그인 완료"를 누르거나 취소해주세요.' });
      runJob(config);
      return json(res, 202, { ok: true });
    }

    // 비밀값: 값은 받기만 하고 절대 돌려주지 않는다 (목록은 id · 이름 · 저장 시각만)
    if (pathname === '/api/secrets' && req.method === 'GET') {
      return json(res, 200, { encryption: encryptionAvailable(), secrets: secrets.listSecrets() });
    }
    if (pathname === '/api/secrets' && req.method === 'POST') {
      const body = await readJson(req);
      if (body.value === undefined || body.value === null || body.value === '') return json(res, 400, { error: '저장할 값이 없습니다.' });
      try {
        const id = secrets.saveSecret(body.id || null, body.value, body.label);
        return json(res, 200, { id });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }
    if (pathname === '/api/secrets/delete' && req.method === 'POST') {
      const body = await readJson(req);
      try {
        secrets.deleteSecret(body.id);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      return json(res, 200, { ok: true });
    }

    // 시나리오: 이 사이트의 시나리오 폴더 위치 · 파일 목록(형식 검사 결과 포함) · 폴더 열기
    if (pathname === '/api/scenarios' && req.method === 'GET') {
      const target = new URL(req.url, 'http://x').searchParams.get('url') || '';
      if (!projects.hostOf(target)) return json(res, 400, { error: '올바른 URL을 먼저 입력해주세요.' });
      const dir = scenarioDirOf(target);
      const { loadScenarios, envKind } = require('../scripts/lib/scenario-specs');
      const items = loadScenarios(dir).map(({ file, scenario, errors }) => ({ file, name: (scenario && scenario.name) || file, errors }));
      return json(res, 200, { dir, items, env: envKind(target, null) });
    }
    if (pathname === '/api/scenarios/open' && req.method === 'POST') {
      const target = (await readJson(req)).url || '';
      if (!projects.hostOf(target)) return json(res, 400, { error: '올바른 URL을 먼저 입력해주세요.' });
      const dir = scenarioDirOf(target);
      fs.mkdirSync(dir, { recursive: true });
      hooks.openPath(dir);
      return json(res, 200, { dir });
    }

    // 프로젝트: 이 사이트의 마지막 실행 설정 (입력 화면 자동 채우기)
    if (pathname === '/api/project' && req.method === 'GET') {
      const saved = projects.get(new URL(req.url, 'http://x').searchParams.get('url') || '');
      return json(res, 200, saved || { config: null });
    }
    if (pathname === '/api/project/clear' && req.method === 'POST') {
      projects.remove((await readJson(req)).url || '');
      return json(res, 200, { config: null });
    }

    res.writeHead(404).end('Not found');
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

/**
 * 서버 시작. port 0 이면 빈 포트를 자동 선택한다. 실제 접속 URL 을 반환.
 */
function start({ port = 0, hooks: overrides = {} } = {}) {
  Object.assign(hooks, overrides);
  prepareWorkspace();
  migrateAuthFiles();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      APP_URL = `http://127.0.0.1:${server.address().port}`;
      resolve(APP_URL);
    });
  });
}

module.exports = { start, summarizeReport, startShare, stopShare, APP_NAME, VERSION };

// ─────────────────────────────────────────────────────────────
// 개발 모드 단독 실행: node app/server.js  (Edge/Chrome 앱 모드 창으로 열기)
// ─────────────────────────────────────────────────────────────

function openBrowserWindow() {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
  ];
  const browser = candidates.find((p) => p && fs.existsSync(p));
  const profileDir = path.join(__dirname, '.profile');
  if (browser) {
    spawn(browser, [`--app=${APP_URL}`, '--window-size=1180,900', `--user-data-dir=${profileDir}`, '--no-first-run'], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  } else {
    spawn('cmd', ['/c', 'start', '', APP_URL], { detached: true, stdio: 'ignore' }).unref();
  }
}

if (require.main === module) {
  const port = Number(process.env.QA_APP_PORT || 4780);
  start({ port })
    .then((url) => {
      console.log(`${APP_NAME} v${VERSION} 실행 중: ${url}`);
      if (!process.argv.includes('--no-window')) openBrowserWindow();
      setInterval(() => {
        if (!state.running && clients.size === 0 && Date.now() - lastSeen > IDLE_EXIT_MS) process.exit(0);
      }, 10 * 1000);
    })
    .catch((e) => {
      if (e.code !== 'EADDRINUSE') throw e;
      // 이미 실행 중이면 창만 다시 연다
      APP_URL = `http://127.0.0.1:${port}`;
      openBrowserWindow();
      process.exit(0);
    });
}
