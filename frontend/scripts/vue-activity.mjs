import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { chromium } from 'playwright-core';

const [mode, artifact = 'ops-vue/dist'] = process.argv.slice(2);
assert.ok(['eager', 'windowed'].includes(mode));
const root = resolve(artifact);
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    if (!path.startsWith(root + sep)) throw new Error('Outside artifact');
    const asset = await readFile(path);
    const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8';
    response.writeHead(200, { 'content-type': type });
    response.end(asset);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
const base = 'http://127.0.0.1:' + server.address().port;
const count = 20_000;
const subject = (id) => id % 1000 === 0 ? '장애 후보 ' + id : '일반 이벤트 ' + id;
const fixture = Buffer.from(JSON.stringify(Array.from({ length: count }, (_, i) => ({ id: i + 1, summary: subject(i + 1) }))));
let browser;

async function waitForSelection(page, id) {
  await page.waitForFunction((expected) => {
    const box = document.querySelector('[data-viewport]');
    const row = document.getElementById('activity-' + expected);
    return row && box.getAttribute('aria-activedescendant') === row.id && row.getAttribute('aria-selected') === 'true';
  }, id);
}

try {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
  for (let round = 1; round <= 3; round++) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      await page.goto(base);
      await page.evaluate(() => document.addEventListener('change', () => performance.mark('activity-input'), { once: true, capture: true }));
      await page.getByLabel('활동 파일').setInputFiles({ name: 'activity.json', mimeType: 'application/json', buffer: fixture });
      await page.waitForFunction(() => document.querySelector('[role=status]').textContent === '20000건');
      await page.waitForFunction(() => performance.getEntriesByName('activity-paint').length === 1);
      const paintMs = await page.evaluate(() => performance.getEntriesByName('activity-paint')[0].startTime -
        performance.getEntriesByName('activity-input')[0].startTime);
      const initialOptions = await page.locator('[role=option]').count();
      const box = page.locator('[role=listbox]');
      assert.equal(await page.locator('#activity-1').getAttribute('aria-posinset'), '1');
      assert.equal(await page.locator('#activity-1').getAttribute('aria-setsize'), String(count));
      await box.focus();
      await page.keyboard.press('End');
      await waitForSelection(page, count);
      assert.equal(await page.locator('[data-selection]').textContent(), subject(count));
      await page.keyboard.press('ArrowUp');
      await waitForSelection(page, count - 1);
      await page.keyboard.press('Home');
      await waitForSelection(page, 1);
      await box.evaluate(el => { el.scrollTop = 10000 * 36; });
      await page.waitForSelector('#activity-10001');
      const atMiddle = await page.locator('[role=option]').count();
      const referenceAtMiddle = await box.getAttribute('aria-activedescendant');
      // The active reference may only name a mounted option.
      if (referenceAtMiddle) assert.equal(await page.locator('#' + referenceAtMiddle).count(), 1);
      await page.getByRole('searchbox', { name: '요약 검색' }).fill('장애 후보');
      await page.waitForFunction(() => document.querySelector('[role=status]').textContent === '20건');
      await box.focus();
      await page.keyboard.press('End');
      await waitForSelection(page, count);
      for (const summary of await page.locator('.summary').allTextContents()) assert.ok(summary.startsWith('장애 후보'));
      await page.getByLabel('활동 파일').setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('[{}]') });
      await page.getByRole('alert').waitFor();
      assert.match(await page.getByRole('status').textContent(), /^20건$/);
      assert.ok(mode === 'eager' ? initialOptions === count : initialOptions <= 24 && atMiddle <= 24);
      console.log(JSON.stringify({ mode, round, dataset: count, initialOptions, atMiddle,
        paintMs: Number(paintMs.toFixed(2)), keyboardPositions: 4, filtered: 20,
        invalidInputPreserved: true, validActiveReference: true }));
    } finally {
      await context.close();
    }
  }
} finally {
  await browser?.close();
  await new Promise(done => server.close(done));
}
