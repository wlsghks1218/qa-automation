// 테스트 브라우저(Chromium · WebKit · Firefox)를 build/pw-browsers 에 받는다 (처음 한 번)
const { spawnSync } = require('child_process');
const path = require('path');

const dir = path.join(__dirname, '..', 'build', 'pw-browsers');
const cli = path.join(path.dirname(require.resolve('@playwright/test/package.json')), 'cli.js');
const r = spawnSync(process.execPath, [cli, 'install', 'chromium', 'webkit', 'firefox'], { stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: dir } });
process.exit(r.status || 0);
