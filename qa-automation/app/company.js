// 회사 기본 AI 서버 주소: 배포하는 사람이 넣어 두면 설치한 사람은 AI 설정 없이 바로 그 서버를 쓴다.
// 찾는 순서: 환경 변수(QA_COMPANY_LLM_URL · QA_COMPANY_LLM_MODEL) → 설치 폴더(실행 파일 옆)의 company.json → app/company.json
// company.json: { "llmServer": "https://ai.example.com/v1", "llmModel": "..." } — 주소만 담는다. 키(비밀값)는 넣지 않는다 (각자 AI 설정에서 입력 · 암호화 저장).
const fs = require('fs');
const path = require('path');

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

/** 회사 서버 설정 { url, model, source } 또는 null */
function company() {
  if (process.env.QA_COMPANY_LLM_URL) return { url: process.env.QA_COMPANY_LLM_URL.trim().replace(/\/+$/, ''), model: (process.env.QA_COMPANY_LLM_MODEL || '').trim(), source: '환경 변수' };
  for (const file of [path.join(path.dirname(process.execPath), 'company.json'), path.join(__dirname, 'company.json')]) {
    const c = readJsonFile(file);
    if (c && typeof c.llmServer === 'string' && c.llmServer.trim()) {
      return { url: c.llmServer.trim().replace(/\/+$/, ''), model: typeof c.llmModel === 'string' ? c.llmModel.trim() : '', source: file };
    }
  }
  return null;
}

module.exports = { company };
