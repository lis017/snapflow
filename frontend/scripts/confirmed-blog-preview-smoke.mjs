import assert from 'node:assert/strict';
import { existsSync, createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const { BROWSER_EXECUTABLE, CONFIRMED_BLOG_BUILD_DIR } = process.env;
assert.ok(BROWSER_EXECUTABLE && existsSync(BROWSER_EXECUTABLE), 'A test browser is required');
assert.ok(CONFIRMED_BLOG_BUILD_DIR && existsSync(CONFIRMED_BLOG_BUILD_DIR), 'The isolated preview build is required');
const root = resolve(CONFIRMED_BLOG_BUILD_DIR);
const mediaTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const campaign = { id: 1, name: '가상 체험단', status: 'SELECTED', visitDate: null, reviewDueDate: null, reapplyDate: null };
let mutations = 0;

const stub = createServer((request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  function json(body, status = 200) {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  }

  if (pathname.startsWith('/api/')) {
    if (request.method !== 'GET') {
      mutations++;
      return json({}, 500);
    }
    if (pathname === '/api/auth/me') return json({ email: 'synthetic@example.test' });
    if (pathname === '/api/campaigns') return json([campaign]);
    return json({ enabled: false, openRouter: false, connected: false });
  }

  const target = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!target.startsWith(root + sep) || !existsSync(target)) {
    response.writeHead(404);
    return response.end();
  }
  response.writeHead(200, { 'content-type': mediaTypes[extname(target)] ?? 'application/octet-stream' });
  createReadStream(target).pipe(response);
});

await new Promise(resolveReady => stub.listen(0, '127.0.0.1', resolveReady));
try {
  const browser = await chromium.launch({ executablePath: BROWSER_EXECUTABLE });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(9000);
    await page.goto('http://127.0.0.1:' + stub.address().port);
    await page.getByRole('button', { name: '블로그 초안 만들기', exact: true }).click();
    const action = page.getByRole('button', { name: '확인한 메모로 초안 만들기', exact: true });
    assert.equal(await action.isDisabled(), true);
    const notes = '예약 금액 확인 못 함.\n북쪽 출입구에서 문의할 예정.';
    await page.getByLabel('내 글 문체 예시').fill('예시에는 12,000원 결제가 있었다.');
    await page.getByLabel('이번 체험 메모').fill(notes);
    await action.click();
    assert.equal(await page.getByLabel('초안 제목').inputValue(), campaign.name + ' 일정 메모');
    assert.equal(await page.getByLabel('초안 본문').inputValue(), notes);
    assert.equal(mutations, 0);
    console.log('Confirmed memo preview passed: input copied verbatim, style example ignored, no provider or billing requests');
  } finally {
    await browser.close();
  }
} finally {
  stub.close();
}
