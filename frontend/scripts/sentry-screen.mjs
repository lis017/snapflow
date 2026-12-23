import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const [mode, target = 'frontend/dist'] = process.argv.slice(2);
assert.ok(['baseline', 'sentry', 'unavailable'].includes(mode));
const dir = resolve(target);
const marker = 'synthetic-private-canary';
const responses = [];
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (url.pathname.startsWith('/api/')) {
      const fixture = {
        '/api/auth/me': { email: 'fixture@example.test' },
        '/api/campaigns/page': { items: [
          { id: 1, version: 0, name: '합성 카드', status: 'APPLIED', visitDate: null, reviewDueDate: null, reapplyDate: null }
        ], nextBefore: null },
        '/api/campaigns/email-reminders': { enabled: false },
      };
      const body = fixture[url.pathname];
      res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(body ?? {}));
    }
    const path = resolve(dir, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (!path.startsWith(dir + sep)) throw new Error('Outside dist');
    const bytes = await readFile(path);
    const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8';
    res.writeHead(200, { 'content-type': type });
    res.end(bytes);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
  for (let round = 1; round <= 3; round++) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    const from = responses.length;
    await page.route(/^(?!http:\/\/127\.0\.0\.1:).*$/, route => route.abort());
    await page.route(/^http:\/\/127\.0\.0\.1:18463\/api\/42\/envelope\//, async route => {
      responses.push(route.request().postData() ?? '');
      await route.fulfill({ status: mode === 'unavailable' ? 503 : 200,
        headers: { 'access-control-allow-origin': '*' }, body: '{}' });
    });
    await page.route(/\/(SchedulePanel|Statistics)-[\w-]+\.js$/, route => route.abort());
    await page.goto(base + '/?private=' + marker);
    await page.getByRole('heading', { name: '합성 카드', exact: true }).waitFor();
    await page.getByRole('button', { name: '체험단 등록', exact: true }).click();
    const name = page.getByRole('textbox', { name: '체험단 이름' });
    await name.fill(marker);
    for (const tab of ['월간 일정', '월간 일정', '기본 통계']) {
      await page.getByRole('button', { name: tab, exact: true }).click();
      await page.getByRole('alert').filter({ hasText: '화면을 불러오지 못했습니다.' }).waitFor();
      await page.getByRole('button', { name: '내 체험단', exact: true }).click();
      assert.equal(await name.inputValue(), marker);
    }
    if (mode !== 'baseline') {
      const waitUntil = Date.now() + 5000;
      while (responses.length < from + 2 && Date.now() < waitUntil) {
        await new Promise(done => setTimeout(done, 50));
      }
    }
    const transmitted = responses.slice(from);
    const events = transmitted.map(body => JSON.parse(body.split('\n')[2]));
    const expected = mode === 'baseline' ? 0 : 2;
    assert.equal(events.length, expected);
    assert.ok(transmitted.every(value => !value.includes(marker) && !value.includes('fixture@example.test')));
    if (expected) {
      assert.deepEqual(events.map(e => e.tags.screen).sort(), ['schedule','stats']);
      assert.ok(events.every(e => e.release === 'snapflow-local-observation' &&
        e.fingerprint.join('/') === 'snapflow-deferred-screen/' + e.tags.screen));
      assert.ok(events.every(e => !e.request && !e.user && !e.breadcrumbs && !e.extra));
    }
    console.log(JSON.stringify({ mode, round, failures: 3, reports: events.length, screenKeys: events.map(e => e.tags.screen).sort(),
      privateCanaries: 0, draftChecks: 3, destinationResponse: mode === 'unavailable' ? 503 : 200 }));
    await context.close();
  }
} finally {
  await browser?.close();
  await new Promise(done => server.close(done));
}
