// TC(TC set): 'TC 작성'에서 만든 테스트 케이스 한 벌. 'TC 보기'에서 보고, 'TC Run'에서 골라 실행하고, 'Dashboard'에서 결과를 모은다.
//
// 폴더 하나 = 묶음 하나 (USER_DIR/tcsets/<id>/)
//   set.json      이름 · 출처(URL · 기획서) · 만든 때 · 앱 버전 · 실행 가능한 테스트 목록(tests)
//   generated/    생성된 테스트 코드(.spec.ts, doc/ · ai/ · scenario/ 하위 폴더 포함) + analysis.json · cases.json · screens/
//   doc.json · doc-mappings.json · ai.json · ai-mappings.json · scenarios.json  (있을 때만)
//   cases.html    TC 보기 화면
//
// 실행할 때는 generated/ 를 작업 폴더(tests/generated)로 복사하고, 고른 테스트만 --test-list 로 실행한다 (다시 분석하지 않음).
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function createTcSetStore({ dir, playwrightCli, playwrightConfig, workspace }) {
  fs.mkdirSync(dir, { recursive: true });
  const setDir = (id) => {
    const safe = String(id || '').replace(/[^\w-]/g, '');
    if (!safe) throw new Error('TC id 가 없습니다.');
    return path.join(dir, safe);
  };
  const readJson = (file, fallback = null) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
      return fallback;
    }
  };

  /** 작업 폴더(tests/generated)의 실행 가능한 테스트 목록 (Playwright --list). 테스트 코드가 공통 도구를 상대 경로로 불러오므로 작업 폴더에서만 목록을 만들 수 있다 */
  function listTests() {
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [playwrightCli, 'test', '--config', playwrightConfig, '--list', '--reporter=json'],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', QA_TEST_SUBDIR: '', QA_BROWSERS: 'chromium' }, cwd: workspace, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
        (err, stdout) => {
          try {
            const report = JSON.parse(String(stdout).slice(String(stdout).indexOf('{')));
            const out = [];
            const walk = (suite, parents, file) => {
              const titles = suite.title && !suite.title.endsWith('.ts') ? [...parents, suite.title] : parents;
              for (const spec of suite.specs || []) {
                const f = (spec.file || file || '').replace(/\\/g, '/');
                out.push({ key: [f, ...titles, spec.title].join(' › '), file: f, group: titles.join(' › ') || f, title: spec.title, line: spec.line });
              }
              for (const s of suite.suites || []) walk(s, titles, suite.file || file);
            };
            for (const s of report.suites || []) walk(s, [], s.file);
            resolve(out);
          } catch {
            resolve([]);
          }
        }
      );
    });
  }

  /**
   * 묶음 저장. generatedDir 의 테스트 코드 · 분석 결과를 그대로 복사하고 실행 가능한 테스트 목록을 만든다.
   * extras: { doc, docMappings, ai, aiMappings, scenarios, casesHtml }
   */
  async function create({ id, name, source, config, appVersion, generatedDir, extras = {} }) {
    const d = setDir(id);
    fs.mkdirSync(d, { recursive: true });
    let tests = [];
    if (generatedDir && fs.existsSync(generatedDir)) {
      // 기획서 TC 의 실행 코드(doc/)는 넣지 않는다 — TC Run 에서 '테스트할 URL' 화면과 그때 짝지어 만든다 (짝지은 결과는 주소별로 저장해 재사용)
      tests = (await listTests()).filter((t) => !t.file.startsWith('doc/'));
      fs.cpSync(generatedDir, path.join(d, 'generated'), { recursive: true, filter: (src) => !/[\\/]doc([\\/]|$)/.test(path.relative(generatedDir, src).replace(/^/, '/')) });
    }
    const files = { doc: extras.doc, 'doc-mappings': extras.docMappings, ai: extras.ai, 'ai-mappings': extras.aiMappings, scenarios: extras.scenarios };
    for (const [f, v] of Object.entries(files)) if (v) fs.writeFileSync(path.join(d, `${f}.json`), JSON.stringify(v, null, 2), 'utf-8');
    if (extras.casesHtml) fs.writeFileSync(path.join(d, 'cases.html'), extras.casesHtml, 'utf-8');
    const docCount = extras.doc ? (extras.doc.testCases || []).length : 0;
    const meta = {
      id, name: name || source.url || source.fileName || id, source, config, appVersion,
      createdAt: new Date().toISOString(),
      counts: { runnable: tests.length, doc: docCount, pages: new Set(tests.map((t) => t.group)).size },
      tests,
    };
    fs.writeFileSync(path.join(d, 'set.json'), JSON.stringify(meta, null, 2), 'utf-8');
    return meta;
  }

  function get(id) {
    const meta = readJson(path.join(setDir(id), 'set.json'));
    if (!meta) return null;
    return { ...meta, dir: setDir(id) };
  }

  function list() {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => readJson(path.join(dir, e.name, 'set.json')))
      .filter(Boolean)
      .map(({ tests, config, ...m }) => ({ ...m, hasCases: fs.existsSync(path.join(dir, m.id, 'cases.html')) }))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  function rename(id, name) {
    const file = path.join(setDir(id), 'set.json');
    const meta = readJson(file);
    if (!meta) throw new Error('TC 를 찾을 수 없습니다.');
    meta.name = String(name || '').trim().slice(0, 100) || meta.name;
    fs.writeFileSync(file, JSON.stringify(meta, null, 2), 'utf-8');
    return meta.name;
  }

  function remove(id) {
    fs.rmSync(setDir(id), { recursive: true, force: true });
  }

  /** 실행 준비: 묶음의 테스트 코드를 작업 폴더로 복사하고, 고른 테스트 목록 파일을 만든다 (keys 가 없으면 전부) */
  /** 실행 준비: 묶음의 테스트 코드를 작업 폴더로 복사 (기획서만 있는 묶음은 빈 폴더) */
  function materialize(id, targetDir) {
    const set = get(id);
    if (!set) throw new Error('TC 를 찾을 수 없습니다.');
    const src = path.join(set.dir, 'generated');
    fs.rmSync(targetDir, { recursive: true, force: true });
    if (fs.existsSync(src)) fs.cpSync(src, targetDir, { recursive: true });
    else fs.mkdirSync(targetDir, { recursive: true });
    return set;
  }

  /** 고른 테스트 목록 파일 (--test-list) */
  function writeTestList(targetDir, keys) {
    const listFile = path.join(targetDir, '.selected-tests.txt');
    fs.writeFileSync(listFile, keys.join('\n') + '\n', 'utf-8');
    return listFile;
  }

  /** 묶음에 결과를 보관 (테스트할 주소별 분석 · 짝짓기 결과 등) */
  function saveExtra(id, name, value) {
    fs.writeFileSync(path.join(setDir(id), `${name}.json`), JSON.stringify(value, null, 2), 'utf-8');
  }

  /** 기획서 TC 를 TC Run 에서 고를 수 있는 목록으로 (실행 결과 그룹 이름과 같게: [기획서] 문서 제목 › "TC-id 제목") */
  function docTests(id) {
    const doc = extra(id, 'doc');
    if (!doc || !doc.testCases) return [];
    return doc.testCases.map((tc) => ({ key: `doc:${tc.id}`, doc: true, group: `[기획서] ${doc.documentTitle}`, title: `${tc.id} ${tc.title}` }));
  }

  const extra = (id, name) => readJson(path.join(setDir(id), `${name}.json`));

  return { dir, create, get, list, rename, remove, materialize, writeTestList, saveExtra, docTests, extra, listTests };
}

module.exports = { createTcSetStore };
