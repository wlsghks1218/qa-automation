// 동작 흐름 설명서 HTML 만들기: docs/how-it-works.html 의 자리표시({{VERSION}} · {{CHANGELOG}} · {{DEPLOYLOG}} · {{SELFTEST}})를 채운다.
// PDF(scripts/build-doc.js)와 화면의 'Work Flow' 탭이 같은 결과를 쓴다 → 설명서를 고치면 둘 다 바로 최신.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf-8'));

/** 버전 정보 (매번 파일에서 읽음 — 서버가 켜진 채로 버전을 올려도 반영) */
const versionInfo = () => readJson(path.join(ROOT, 'app', 'version.json'));

/** 버전 이력 (최신이 앞) */
const changelog = () => [...readJson(path.join(ROOT, 'docs', 'changelog.json'))].reverse();

/** git 배포 태그 (qa-kc-v*) — git 이 없으면 빈 목록 */
function deployTags() {
  try {
    const out = execFileSync('git', ['for-each-ref', '--sort=-creatordate', '--format=%(refname:short)|%(creatordate:short)|%(objectname:short)|%(subject)', 'refs/tags/qa-kc-v*'], { cwd: ROOT, encoding: 'utf-8', windowsHide: true });
    return out.trim().split('\n').filter(Boolean).map((l) => {
      const [tag, date, hash, ...subject] = l.split('|');
      return { tag, date, hash, subject: subject.join('|') };
    });
  } catch {
    return [];
  }
}

function changelogTable() {
  const rows = changelog()
    .map((v) => `<tr><td class="k">v${esc(v.version)}</td><td style="white-space:nowrap">${esc(v.date)}</td><td><ul>${v.changes.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>${v.tag ? `<div class="small">배포 태그 <code>${esc(v.tag)}</code></div>` : ''}</td></tr>`)
    .join('');
  return `<table><tr><th>버전</th><th>날짜</th><th>변경 내용</th></tr>${rows}</table>`;
}

function deployTable() {
  const tags = deployTags();
  if (!tags.length) return '<p class="small">git 기록을 읽을 수 없어 배포 기록을 생략했습니다.</p>';
  return `<table><tr><th>배포 태그</th><th>날짜</th><th>커밋</th><th>커밋 메시지</th></tr>${tags
    .map((t) => `<tr><td class="k"><code>${esc(t.tag)}</code></td><td style="white-space:nowrap">${esc(t.date)}</td><td><code>${esc(t.hash)}</code></td><td>${esc(t.subject)}</td></tr>`)
    .join('')}</table>`;
}

function selftestHtml() {
  try {
    const st = readJson(path.join(ROOT, 'selftest', 'reports', 'latest.json'));
    return `<p><b>v${esc(st.appVersion)}</b> · ${esc(st.ranAt.slice(0, 16).replace('T', ' '))} 실행 · 테스트 사이트 ${st.pages}페이지 · 케이스 ${st.cases}개 · 확인 항목 ${st.checks}개</p>
<table><tr><th>지표</th><th>결과</th><th>기준</th></tr>
<tr><td class="k">감지율</td><td><b>${st.detected} / ${st.defects} (${st.detectionRate}%)</b></td><td>심은 버그를 모두 실패로 잡아야 함 (100%)</td></tr>
<tr><td class="k">오탐</td><td><b>${st.falsePositives}건</b></td><td>정상 사이트에서 실패가 없어야 함 (0건)</td></tr>
<tr><td class="k">커버리지</td><td>${st.coverageRate ?? '-'}%</td><td>찾은 클릭 요소 중 동작까지 확인한 비율</td></tr></table>
<table><tr><th>버그</th><th>영역</th><th>심은 버그</th><th>결과</th></tr>${st.results
      .map((r) => `<tr><td class="k">${esc(r.id)}</td><td style="white-space:nowrap">${esc(r.area)}</td><td>${esc(r.desc)}${r.by ? `<div class="small">${esc(r.by)}</div>` : ''}</td><td>${r.detected ? '<span class="tag t-green">감지</span>' : '<span class="tag t-orange">놓침</span>'}</td></tr>`)
      .join('')}</table>${st.falsePositiveList && st.falsePositiveList.length ? `<p class="small">오탐 목록: ${st.falsePositiveList.map((f) => esc(`${f.test} · ${f.check}`)).join(' / ')}</p>` : ''}`;
  } catch {
    return '<p class="small">아직 자가 검증을 실행하지 않았습니다 (<code>npm run selftest</code>).</p>';
  }
}

/** 자리표시를 채운 설명서 HTML */
function renderDoc() {
  const { version } = versionInfo();
  return fs
    .readFileSync(path.join(ROOT, 'docs', 'how-it-works.html'), 'utf-8')
    .replace('{{SELFTEST}}', selftestHtml())
    .replace(/\{\{VERSION\}\}/g, version)
    .replace('{{CHANGELOG}}', changelogTable())
    .replace('{{DEPLOYLOG}}', deployTable());
}

module.exports = { renderDoc, changelog, deployTags, versionInfo };
