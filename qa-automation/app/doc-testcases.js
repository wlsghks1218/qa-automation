const { generateJson } = require('./llm');

// 기획서(PDF/이미지/텍스트) → 기능 단위 테스트 케이스 생성 (선택한 AI 공급자)

const INLINE_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];
const TEXT_TYPES = ['text/plain', 'text/markdown', 'text/csv'];

const SCHEMA = {
  type: 'object',
  properties: {
    documentTitle: { type: 'string', description: '기획서 제목 또는 대상 서비스/화면 이름' },
    features: {
      type: 'array',
      description: '기획서에서 확인된 기능/화면 목록',
      items: { type: 'string' },
    },
    testCases: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'TC-001 형식' },
          feature: { type: 'string', description: '대상 기능 또는 화면' },
          title: { type: 'string' },
          type: { type: 'string', enum: ['기능', 'UI', '예외', '경계값', '권한', '연동'] },
          priority: { type: 'string', enum: ['High', 'Medium', 'Low'] },
          precondition: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          expected: { type: 'string' },
          source: { type: 'string', description: '근거가 된 기획서 위치(페이지/섹션)' },
        },
        required: ['id', 'feature', 'title', 'type', 'priority', 'steps', 'expected'],
      },
    },
    openQuestions: {
      type: 'array',
      description: '기획서에 명시되지 않아 확인이 필요한 사항',
      items: { type: 'string' },
    },
  },
  required: ['documentTitle', 'features', 'testCases'],
};

const PROMPT = `당신은 시니어 QA 엔지니어입니다. 첨부된 기획서를 분석해 테스트 케이스를 작성하세요.

규칙:
- 기획서에 근거가 있는 동작만 TC로 작성하고, 각 TC의 source 에 근거 위치(페이지/섹션)를 적으세요.
- 기획서에 없는 동작을 추측해서 만들지 마세요. 모호하거나 누락된 정책은 openQuestions 에 적으세요.
- 기능별로 정상 흐름(기능/UI) TC를 먼저 작성하고, 명시된 제약이 있으면 예외·경계값·권한 TC를 추가하세요.
- steps 는 사용자가 화면에서 수행하는 동작 단위로, expected 는 관찰 가능한 결과로 작성하세요.
- 모든 내용은 한국어로 작성하세요.`;

function toParts(file) {
  const type = (file.type || '').toLowerCase();
  if (INLINE_TYPES.includes(type)) {
    return [{ kind: 'file', mimeType: type, data: file.data, name: file.name }];
  }
  if (TEXT_TYPES.includes(type) || /\.(txt|md|csv)$/i.test(file.name)) {
    return [{ kind: 'text', text: `기획서 (${file.name}):\n\n${Buffer.from(file.data, 'base64').toString('utf-8')}` }];
  }
  throw new Error(`지원하지 않는 파일 형식입니다: ${file.name} (PDF, PNG, JPG, WEBP, TXT, MD 지원)`);
}

/** llm: { provider, apiKey, model } · onProgress(문구) */
async function generateDocTestCases(file, { url, llm, onProgress = () => {}, onPages = () => {} }) {
  const context = url ? `\n\n테스트 대상 URL: ${url}` : '';
  // 사내 LLM 은 PDF 를 직접 읽지 못해 페이지 그림으로 보낸다. 쪽수가 많으면 앞쪽만 보면 기능 화면을 놓치므로 묶음으로 전부 읽는다
  if (llm.local && (file.type || '').toLowerCase() === 'application/pdf') {
    const batched = await pdfInBatches(file, { llm, context, onProgress, onPages });
    if (batched) return batched;
  }
  const parsed = await generateJson({ ...llm, parts: [...toParts(file), { kind: 'text', text: PROMPT + context }], schema: SCHEMA });
  parsed.testCases = parsed.testCases || [];
  parsed.openQuestions = parsed.openQuestions || [];
  return parsed;
}

// ── 쪽수가 많은 PDF (사내 LLM) ─────────────────────────────
const SINGLE_CALL_PAGES = 12; // 이 이하면 한 번에 (llm.js 의 PDF_IMAGE_PAGES 와 같음)
const BATCH_PAGES = 6; // 한 번에 보여 주는 페이지 수 (작은 모델도 페이지마다 집중하도록)
const MAX_PAGES = 150;

const BATCH_PROMPT = `당신은 시니어 QA 엔지니어입니다. 지금 보여 주는 것은 기획서의 일부 페이지입니다.

규칙:
- **이 페이지들에 실제로 보이는 화면 · 버튼 · 문구 · 흐름만** TC 로 작성하세요. 보이지 않는 기능을 추측해서 만들지 마세요.
- 표지 · 목차 · 팀 소개 · 일정표 · 기술 스택 · 배포 과정 · 후기처럼 테스트할 화면 동작이 없는 페이지는 TC 를 만들지 말고 testCases 를 빈 배열로 두세요.
- 각 TC 의 source 에는 근거가 된 페이지 번호를 "N쪽" 형식으로 적으세요 (지금 보여 준 페이지 번호만).
- 화면에 적힌 버튼 이름 · 안내 문구는 그대로 옮기세요 (예: "수정이 완료되었습니다").
- 정상 흐름을 먼저, 화면에 적힌 조건(오류 문구 · 확인/취소 · 권한)이 있으면 예외 TC 도 작성하세요.
- 모호하거나 빠진 정책은 openQuestions 에 적으세요. 모든 내용은 한국어로.`;

const normKey = (s) => String(s || '').toLowerCase().replace(/[\s·\-_/()[\]"'.,:]+/g, '');
const hamming = (a, b) => [...a].reduce((n, c, i) => n + (c !== b[i] ? 1 : 0), 0);

async function pdfInBatches(file, { llm, context, onProgress, onPages }) {
  const { renderPdfPages } = require('./pdf-pages');
  const { pdfText } = require('./llm');
  const [text, shots] = await Promise.all([pdfText(file.data).catch(() => ''), renderPdfPages(file.data, { maxPages: MAX_PAGES, scale: 1.25 }).catch(() => ({ pages: [], total: 0 }))]);
  if (shots.total <= SINGLE_CALL_PAGES || !shots.pages.length) return null;

  // 페이지별 글자 ([N쪽] 표시로 나뉘어 있다)
  const textOf = {};
  for (const m of String(text || '').matchAll(/\[(\d+)쪽\]([\s\S]*?)(?=\[\d+쪽\]|$)/g)) textOf[Number(m[1])] = m[2].trim();
  // 빈 페이지 · 제목만 있는 슬라이드 · 바로 앞과 거의 같은 페이지는 건너뛴다
  const kept = [];
  const skipped = [];
  for (const pg of shots.pages) {
    const prev = kept[kept.length - 1];
    const words = (textOf[pg.page] || '').length;
    if ((pg.ink < 0.02 && words < 60) || (prev && pg.hash && hamming(pg.hash, prev.hash) <= 2)) skipped.push(pg.page);
    else kept.push(pg);
  }
  const per = Math.max(1, Math.min(12, Number(llm.pagesPerBatch) || BATCH_PAGES));
  onProgress(`PDF ${shots.total}쪽 중 ${kept.length}쪽을 ${per}쪽씩 읽습니다${skipped.length ? ` (빈 · 제목만 있는 · 같은 페이지 ${skipped.length}쪽 건너뜀)` : ''}`);
  const doc = await readPagesInBatches({ name: file.name || 'document.pdf', total: shots.total, pages: kept, textOf, llm, context, onProgress, onPages });
  doc.pages = { total: shots.total, read: kept.length, skipped, dropped: doc.dropped };
  delete doc.dropped;
  return doc;
}

/**
 * 페이지(그림 + 그 페이지 글자)를 BATCH_PAGES 개씩 사내 LLM 에 보여 주고 TC 를 모은다 (PDF · 기획서 링크 공용).
 * TC 마다 근거 페이지를 확인해 보여 주지 않은 페이지를 근거로 든 TC 는 버리고, 같은 TC 는 합친다.
 */
async function readPagesInBatches({ name, total, pages: kept, textOf, llm, context, onProgress, onPages = () => {} }) {
  const per = Math.max(1, Math.min(12, Number(llm.pagesPerBatch) || BATCH_PAGES));
  let read = 0;
  onPages(0, kept.length);
  let title = '';
  const features = [];
  const testCases = [];
  const openQuestions = [];
  const seenTc = new Set();
  let dropped = 0;
  for (let i = 0; i < kept.length; i += per) {
    const batch = kept.slice(i, i + per);
    const nums = batch.map((p) => p.page);
    onProgress(`${nums.length > 1 ? `${nums[0]}~${nums[nums.length - 1]}` : nums[0]}쪽 읽는 중… (${read + batch.length}/${kept.length})`);
    const known = features.length ? `\n지금까지 찾은 기능(같은 기능이면 이 이름을 그대로 쓰세요): ${features.slice(0, 40).join(', ')}` : '';
    const parts = [
      { kind: 'text', text: `기획서 (${name}) 전체 ${total}쪽 중 ${nums.join(', ')}쪽${title ? ` · 문서: ${title}` : ''}${known}` },
      ...batch.flatMap((p) => [
        { kind: 'text', text: `[${p.page}쪽]${textOf[p.page] ? `\n${textOf[p.page].slice(0, 3000)}` : ''}` },
        { kind: 'file', mimeType: p.mimeType, data: p.data },
      ]),
      { kind: 'text', text: BATCH_PROMPT + context },
    ];
    const r = await generateJson({ ...llm, parts, schema: SCHEMA });
    if (!title && r.documentTitle) title = r.documentTitle;
    for (const f of r.features || []) if (f && !features.some((x) => normKey(x) === normKey(f))) features.push(f);
    for (const q of r.openQuestions || []) if (q && !openQuestions.includes(q)) openQuestions.push(q);
    for (const tc of r.testCases || []) {
      // 근거 페이지가 이번에 보여 준 페이지가 아니면(보지 않은 내용을 지어낸 것) 버린다. 근거가 비어 있으면 이번 묶음으로 적는다
      const cited = [...String(tc.source || '').matchAll(/\d+/g)].map((m) => Number(m[0]));
      if (cited.length && !cited.some((n) => nums.includes(n))) {
        dropped++;
        continue;
      }
      const key = `${normKey(tc.feature)}|${normKey(tc.title)}`;
      if (seenTc.has(key)) continue;
      seenTc.add(key);
      testCases.push({ ...tc, steps: tc.steps || [], source: cited.length ? tc.source : `${nums[0]}~${nums[nums.length - 1]}쪽` });
    }
    read += batch.length;
    onPages(read, kept.length);
    onProgress(`${read}/${kept.length}쪽 완료 · TC ${testCases.length}건${dropped ? ` (보지 않은 페이지를 근거로 든 TC ${dropped}건 제외)` : ''}`);
  }
  testCases.forEach((tc, k) => (tc.id = `TC-${String(k + 1).padStart(3, '0')}`));
  return { documentTitle: title || name, features, testCases, openQuestions, dropped };
}

// ── 기획서 링크 (위키 · Confluence · Notion · Google Docs 공개 링크 등) ────────────
// 브라우저로 링크를 열어 화면 높이만큼 나눠 캡처하고, 글자는 보이는 위치에 따라 그 구간에 붙인다 → PDF 와 같은 방식으로 6구간씩 읽음
const LINK_SEGMENT_H = 1400;
const LINK_MAX_SEGMENTS = 40;

async function readSpecLink(link, { storageState, onProgress = () => {} } = {}) {
  const { chromium } = require('@playwright/test');
  const browser = await chromium.launch({ channel: 'chromium' });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: LINK_SEGMENT_H }, locale: 'ko-KR', ...(storageState ? { storageState } : {}) });
    const page = await context.newPage();
    const res = await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (res && res.status() >= 400) throw new Error(`기획서 링크를 열 수 없습니다 (HTTP ${res.status()}). 주소 · 권한(로그인)을 확인해주세요.`);
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    // 늦게 그려지는 내용(지연 로딩 그림 · 긴 문서)까지 나오도록 끝까지 한 번 스크롤
    await page.evaluate(async () => {
      for (let y = 0; y < document.documentElement.scrollHeight; y += 800) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 120));
      }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(800);
    const info = await page.evaluate((segH) => {
      const segs = {};
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) {
        const n = w.currentNode;
        const t = (n.textContent || '').replace(/\s+/g, ' ').trim();
        if (!t) continue;
        const el = n.parentElement;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || ['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(el.tagName)) continue;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        const i = Math.floor((r.top + window.scrollY) / segH);
        (segs[i] = segs[i] || []).push(t);
      }
      return { title: document.title, height: document.documentElement.scrollHeight, segs };
    }, LINK_SEGMENT_H);
    const count = Math.min(LINK_MAX_SEGMENTS, Math.max(1, Math.ceil(info.height / LINK_SEGMENT_H)));
    onProgress(`기획서 링크 "${info.title || link}": 화면 ${count}구간으로 나눠 캡처합니다${info.height > LINK_SEGMENT_H * LINK_MAX_SEGMENTS ? ` (앞 ${LINK_MAX_SEGMENTS}구간만)` : ''}`);
    const pages = [];
    const textOf = {};
    for (let i = 0; i < count; i++) {
      const y = i * LINK_SEGMENT_H;
      const h = Math.min(LINK_SEGMENT_H, info.height - y);
      if (h <= 20) break;
      const shot = await page.screenshot({ fullPage: true, clip: { x: 0, y, width: 1280, height: h } });
      const text = [...new Set(info.segs[i] || [])].join('\n');
      // 글자도 거의 없고 캡처도 작으면(빈 여백) 건너뜀
      if (text.length < 10 && shot.length < 15000) continue;
      pages.push({ page: i + 1, mimeType: 'image/png', data: shot.toString('base64') });
      textOf[i + 1] = text;
    }
    if (!pages.length) throw new Error('기획서 링크에서 읽을 내용을 찾지 못했습니다 (빈 페이지이거나 로그인이 필요한 페이지일 수 있습니다).');
    return { title: info.title, total: count, pages, textOf };
  } finally {
    await browser.close();
  }
}

/** 기획서 링크 → TC. storageState: 그 사이트에 저장된 로그인(있으면) */
async function generateLinkTestCases(link, { url, llm, storageState, onProgress = () => {}, onPages = () => {} }) {
  const context = url ? `\n\n테스트 대상 URL: ${url}` : '';
  const read = await readSpecLink(link, { storageState, onProgress });
  const doc = await readPagesInBatches({ name: read.title || link, total: read.total, pages: read.pages, textOf: read.textOf, llm, context, onProgress, onPages });
  doc.pages = { total: read.total, read: read.pages.length, skipped: [], dropped: doc.dropped };
  doc.sourceLink = link;
  delete doc.dropped;
  return doc;
}

// ─────────────────────────────────────────────────────────────
// 기획서 TC ↔ 크롤러가 탐지한 실제 화면 요소 매핑
// ─────────────────────────────────────────────────────────────

const MAPPING_SCHEMA = {
  type: 'object',
  properties: {
    mappings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          tcId: { type: 'string' },
          status: {
            type: 'string',
            enum: ['automated', 'not_found', 'manual'],
            description: 'automated: 화면 요소로 자동 실행 가능 / not_found: 대응하는 화면 요소 없음 / manual: 로그인·실데이터·외부 조건 필요',
          },
          reason: { type: 'string', description: 'not_found / manual 인 이유, automated 면 매핑 근거' },
          startPage: { type: 'string', description: '테스트를 시작할 페이지 ID (예: P03)' },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                featureId: { type: 'string', description: '화면 요소 ID (예: P03-F02)' },
                action: { type: 'string', enum: ['click', 'fill', 'check'] },
                value: { type: 'string', description: 'fill 일 때 입력값' },
              },
              required: ['featureId', 'action'],
            },
          },
          expectations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                kind: {
                  type: 'string',
                  enum: ['url', 'newTab', 'text', 'visible', 'hidden'],
                  description: 'url: 이동해야 하는 경로 / newTab: 새 탭으로 열려야 하는 도메인 / text: 보여야 하는 문구 / visible·hidden: featureId 요소의 노출 여부',
                },
                value: { type: 'string' },
                featureId: { type: 'string' },
              },
              required: ['kind'],
            },
          },
          observedConflict: {
            type: 'string',
            description: '크롤러가 관찰한 실제 동작이 기획서 기대 결과와 다르면 그 차이를 설명. 같으면 빈 문자열',
          },
        },
        required: ['tcId', 'status', 'reason'],
      },
    },
  },
  required: ['mappings'],
};

const MAPPING_PROMPT = `당신은 QA 자동화 엔지니어입니다. 아래 [기획서 TC]를 [화면 요소 목록]과 매핑해 자동 실행 계획을 만드세요.

[화면 요소 목록]은 크롤러가 실제 사이트를 열어 요소를 직접 클릭해 보고 기록한 것입니다.
형식: 요소ID [관찰된 동작] "요소 이름" → 관찰된 결과
관찰된 동작: navigate=페이지 이동, newTab=새 탭, modal=모달/시트 노출, reveal=콘텐츠 노출, toggle=펼침, tab=탭 전환, input=입력창, check=선택 컨트롤, none=변화 없음

규칙:
- 모든 TC에 대해 정확히 하나의 매핑을 반환하세요.
- expectations 는 반드시 "기획서의 기대 결과" 기준으로 작성하세요. 관찰된 결과로 바꿔 쓰지 마세요.
  관찰된 결과가 기획서와 다르면 observedConflict 에 차이를 적으세요 (테스트는 기획서 기준으로 실패하게 됩니다).
- url 값은 "/경로" 형식, newTab 값은 도메인, text 값은 화면에 실제로 나타날 짧은 문구(기획서 표현 그대로)로 작성하세요.
- 요소 이름이 기획서 표현과 조금 달라도 같은 기능이면 매핑하세요. 대응 요소가 전혀 없으면 status=not_found.
- 로그인 상태, 실제 자산/결제, 외부 시스템 연동이 있어야 검증 가능한 TC는 status=manual.
- P00 요소(공통 헤더/내비/푸터)는 모든 페이지에 있습니다. startPage 는 첫 동작 요소가 있는 페이지 ID 입니다.
- 목록에 없는 요소ID를 만들어내지 마세요.`;

function inventoryText(analysis) {
  const fmt = (f) => {
    const target = f.url ? ` → ${f.url}` : f.text ? ` → "${f.text}"` : f.expanded ? ` → aria-expanded=${f.expanded}` : '';
    return `  - ${f.id} [${f.type}] "${f.label}"${target}`;
  };
  const lines = [`## P00 공통 레이아웃 (${analysis.common.url})`, ...analysis.common.features.map(fmt)];
  for (const p of analysis.pages) {
    lines.push(``, `## ${p.id} ${p.path}${p.title ? ` - ${p.title}` : ''}`);
    if (p.keyTexts.length) lines.push(`  핵심 문구: ${p.keyTexts.map((t) => `"${t}"`).join(', ')}`);
    lines.push(...p.features.map(fmt));
  }
  return lines.join('\n');
}

// 한 번에 보내는 TC 수 (사용자 TC 파일은 수백 건이라 나눠서 매핑)
const MAP_CHUNK = 40;

async function mapDocToFeatures(doc, analysis, llm, onProgress = () => {}) {
  const inventory = inventoryText(analysis);
  const mappings = [];
  for (let i = 0; i < doc.testCases.length; i += MAP_CHUNK) {
    const chunk = doc.testCases.slice(i, i + MAP_CHUNK);
    const tcText = chunk
      .map((tc) => `- ${tc.id} [${tc.feature}] ${tc.title}${tc.precondition ? `\n  사전조건: ${tc.precondition}` : ''}\n  절차: ${tc.steps.join(' → ')}\n  기대 결과: ${tc.expected}`)
      .join('\n');
    const prompt = `${MAPPING_PROMPT}\n\n[기획서 TC]\n${tcText}\n\n[화면 요소 목록]\n${inventory}`;
    const result = await generateJson({ ...llm, parts: [{ kind: 'text', text: prompt }], schema: MAPPING_SCHEMA });
    mappings.push(...(result.mappings || []));
    onProgress(Math.min(i + MAP_CHUNK, doc.testCases.length), doc.testCases.length);
  }
  return validateMappings(doc, analysis, mappings);
}

/** LLM 결과 검증: 없는 요소 ID, 누락된 TC, 실행 불가능한 계획은 자동화 대상에서 제외 */
function validateMappings(doc, analysis, mappings) {
  const featureIds = new Set([...analysis.common.features, ...analysis.pages.flatMap((p) => p.features)].map((f) => f.id));
  const pageIds = new Set(analysis.pages.map((p) => p.id));
  const byId = new Map(mappings.map((m) => [m.tcId, m]));

  return doc.testCases.map((tc) => {
    const m = byId.get(tc.id);
    if (!m) return { tcId: tc.id, status: 'not_found', reason: '매핑 결과 없음', steps: [], expectations: [] };
    const steps = m.steps || [];
    const expectations = m.expectations || [];
    if (m.status !== 'automated') return { ...m, steps: [], expectations: [] };

    const badIds = [...steps.map((s) => s.featureId), ...expectations.map((e) => e.featureId).filter(Boolean)].filter((id) => !featureIds.has(id));
    if (badIds.length) return { ...m, status: 'not_found', reason: `존재하지 않는 요소 ID: ${badIds.join(', ')}`, steps: [], expectations: [] };

    const usable = expectations.filter((e) => (['visible', 'hidden'].includes(e.kind) ? !!e.featureId : !!(e.value || '').trim()));
    if (!usable.length) return { ...m, status: 'manual', reason: '자동 검증 가능한 기대 결과가 없음', steps: [], expectations: [] };

    return { ...m, startPage: pageIds.has(m.startPage) ? m.startPage : analysis.pages[0].id, steps, expectations: usable };
  });
}

function toCsv(doc) {
  const header = ['ID', '기능', '제목', '유형', '우선순위', '사전조건', '테스트 절차', '기대 결과', '근거'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = doc.testCases.map((tc) =>
    [tc.id, tc.feature, tc.title, tc.type, tc.priority, tc.precondition, tc.steps.map((s, i) => `${i + 1}. ${s}`).join('\n'), tc.expected, tc.source]
      .map(esc)
      .join(',')
  );
  // 엑셀에서 한글이 깨지지 않도록 BOM 포함
  return '﻿' + [header.map(esc).join(','), ...rows].join('\r\n');
}

module.exports = { generateDocTestCases, generateLinkTestCases, readSpecLink, mapDocToFeatures, validateMappings, toCsv };
