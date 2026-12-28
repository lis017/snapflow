import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright-core';

const [mode, artifact = 'frontend/dist', ...extra] = process.argv.slice(2);
assert.ok(['eager', 'split'].includes(mode) && extra.length === 0, 'Usage: mobile-bundle.mjs eager|split [dist]');
const dir = resolve(artifact);
const campaign = { id: 1, name: '브라우저 검증 체험단', status: 'SELECTED', visitDate: '2027-01-15',
  reviewDueDate: null, reapplyDate: null };
const media = { js: 'text/javascript', css: 'text/css', html: 'text/html; charset=utf-8', json: 'application/json' };
const gzip = new Map();

function fixtureApi(request, response, url) {
  function send(value, status = 200) {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(value));
  }
  if (url.pathname === '/api/auth/me') {
    return request.headers.cookie?.split('; ').includes('lab_fixture=authenticated')
      ? send({ email: 'mobile-fixture@example.test' }) : send({}, 401);
  }
  if (url.pathname === '/api/campaigns') return send([campaign]);
  if (url.pathname === '/api/campaigns/page') return send({ items: [campaign], nextBefore: null });
  if (url.pathname === '/api/campaigns/schedule') return send([]);
  if (url.pathname === '/api/campaigns/email-reminders') return send({ enabled: false });
  if (url.pathname === '/api/campaigns/statistics') return send({
    month: url.searchParams.get('month'), monthlyRegistered: 1, unknownRegistration: 0,
    statusCounts: { APPLIED: 0, SELECTED: 1, VISITED: 0, REVIEW_COMPLETED: 0 },
  });
  return send({}, 404);
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) return fixtureApi(request, response, url);
    const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
    const path = resolve(dir, '.' + pathname);
    if (!path.startsWith(dir + sep)) throw new Error('Outside build output');
    let content = await readFile(path);
    const extension = path.split('.').at(-1);
    const headers = { 'content-type': media[extension] ?? 'application/octet-stream',
      'cache-control': pathname.startsWith('/assets/') ? 'public,max-age=31536000,immutable' : 'no-store' };
    if (extension === 'js') {
      if (!gzip.has(path)) gzip.set(path, gzipSync(content));
      content = gzip.get(path);
      headers['content-encoding'] = 'gzip';
    }
    response.writeHead(200, { ...headers, 'content-length': content.byteLength });
    response.end(content);
  } catch {
    response.writeHead(404);
    response.end();
  }
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const base = 'http://127.0.0.1:' + server.address().port;
let browser;

async function context(authenticated, work) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  try {
    if (authenticated) await ctx.addCookies([{ name: 'lab_fixture', value: 'authenticated', url: base }]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(7000);
    const responses = [];
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/assets/') && url.pathname.endsWith('.js') && response.ok()) {
        const n = Number(response.headers()['content-length']);
        if (n > 0) responses.push({ pathname: url.pathname, bytes: n });
      }
    });
    return await work(page, () => ({
      assets: responses.length, gzipBytes: responses.reduce((sum, item) => sum + item.bytes, 0),
    }));
  } finally {
    await ctx.close();
  }
}

try {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
  for (let round = 1; round <= 3; round++) {
    const login = await context(false, async (page, collected) => {
      await page.goto(base);
      await page.getByRole('heading', { name: '로그인', exact: true }).waitFor();
      return collected();
    });
    const results = await context(true, async (page, collected) => {
      await page.goto(base);
      await page.getByRole('heading', { name: campaign.name }).waitFor();
      const dashboard = collected();
      await page.getByRole('button', { name: '체험단 등록', exact: true }).click();
      await page.getByRole('textbox', { name: '체험단 이름' }).fill('미저장 브라우저 검증');
      const schedule = page.getByRole('button', { name: '월간 일정', exact: true });
      await schedule.click();
      await page.getByText('등록된 일정이 없습니다.', { exact: true }).waitFor();
      const afterSchedule = collected();
      await page.getByRole('button', { name: '내 체험단', exact: true }).click();
      assert.equal(await page.getByRole('textbox', { name: '체험단 이름' }).inputValue(), '미저장 브라우저 검증');
      await schedule.click();
      await page.getByText('등록된 일정이 없습니다.', { exact: true }).waitFor();
      const afterRevisit = collected();
      await page.getByRole('button', { name: '기본 통계', exact: true }).click();
      await page.getByRole('heading', { name: '기본 통계', exact: true }).waitFor();
      await page.getByRole('button', { name: '계정 관리', exact: true }).click();
      await page.getByRole('heading', { name: '계정 관리', exact: true }).waitFor();
      const allTabs = collected();
      await page.getByRole('button', { name: '내 체험단', exact: true }).click();
      await page.getByRole('button', { name: '취소', exact: true }).click();
      await page.getByRole('button', { name: /^(AI로 등록|스크린샷으로 등록)$/ }).click();
      await page.getByRole('heading', { name: 'AI로 등록 초안 만들기', exact: true }).waitFor();
      await page.getByRole('button', { name: '직접 등록', exact: true }).click();
      await page.getByRole('textbox', { name: '체험단 이름' }).waitFor();
      return { dashboard, allTabs, firstScheduleAdditional: afterSchedule.gzipBytes - dashboard.gzipBytes,
        extractionAdditional: collected().gzipBytes - allTabs.gzipBytes,
        secondScheduleAdditional: afterRevisit.gzipBytes - afterSchedule.gzipBytes, draftRetained: true };
    });
    if (mode === 'split') {
      assert.ok(login.gzipBytes < results.dashboard.gzipBytes, 'Dashboard must stay outside cold login');
      assert.ok(login.gzipBytes <= 72000, 'Cold login gzip transfer budget');
      assert.ok(results.firstScheduleAdditional > 0, 'Schedule first visit loads the deferred chunk');
      assert.ok(results.extractionAdditional > 0, 'AI extraction loads only through its action');
      assert.equal(results.secondScheduleAdditional, 0, 'Schedule revisit reuses the module');
    }
    console.log(JSON.stringify({ mode, round, login, ...results }));
  }
  if (mode === 'split') {
    await context(true, async page => {
      let blocked = 0;
      await page.route('**/assets/SchedulePanel-*.js', async route => {
        blocked++;
        await route.abort('failed');
      });
      await page.goto(base);
      await page.getByRole('heading', { name: campaign.name }).waitFor();
      await page.getByRole('button', { name: '체험단 등록', exact: true }).click();
      await page.getByRole('textbox', { name: '체험단 이름' }).fill('청크 오류 직전의 입력');
      await page.getByRole('button', { name: '월간 일정', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: '화면을 불러오지 못했습니다.' }).waitFor();
      assert.equal(blocked, 1);
      await page.getByRole('button', { name: '내 체험단', exact: true }).click();
      assert.equal(await page.getByRole('textbox', { name: '체험단 이름' }).inputValue(), '청크 오류 직전의 입력');
      console.log(JSON.stringify({ mode, scenario: 'schedule_chunk_failure', blocked, localizedFallback: true, draftRetained: true }));
    });
  }
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
