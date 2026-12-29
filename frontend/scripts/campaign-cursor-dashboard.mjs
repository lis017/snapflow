import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = new URL(process.env.SMOKE_BASE_URL);
assert.equal(base.protocol, 'http:');
assert.equal(base.hostname, '127.0.0.1');
const mode = process.argv[2];
assert.ok(['baseline', 'candidate'].includes(mode));
const fixture = Array.from({ length: 240 }, (_, index) => {
  const id = 240 - index;
  return { id, version: 0, name: id === 42 ? 'Ｆｉｘｔｕｒｅ   대상' : '합성 체험단 ' + id,
    status: 'APPLIED', visitDate: null, reviewDueDate: null, reapplyDate: null };
});
const field = (value) => ({ value, evidence: value });
const draft = {
  name: field('fixture 대상'), status: field('APPLIED'), visitDate: field(null),
  reviewDueDate: field(null), reapplyDate: field(null),
};
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });

async function screen({ failHistory = false, holdHistory = null } = {}) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(8_000);
  const lists = [];
  let failNextPage = true;
  let historicalRequests = 0;
  let draftsRequested = 0;
  const writes = [];

  async function list(route, data, before = null) {
    const body = JSON.stringify(data);
    lists.push({ before, bytes: Buffer.byteLength(body), kind: Array.isArray(data) ? 'full' : 'page' });
    await route.fulfill({ contentType: 'application/json', body });
  }
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/auth/me') return route.fulfill({ json: { email: 'fixture@example.test' } });
    if (url.pathname === '/api/auth/csrf') return route.fulfill({ json: { headerName: 'X-Fixture', token: 'synthetic' } });
    if (url.pathname === '/api/campaigns/extract/availability') return route.fulfill({ json: { state: 'ready' } });
    if (url.pathname === '/api/campaigns/extract') {
      draftsRequested++;
      return route.fulfill({ json: holdHistory && draftsRequested > 1
        ? { ...draft, name: field('합성 새 초안') } : draft });
    }
    if (url.pathname === '/api/campaigns/42' && route.request().method() === 'PUT') {
      const payload = route.request().postDataJSON();
      assert.equal(route.request().headers()['if-match'], '"0"');
      writes.push(42);
      return route.fulfill({ json: { ...payload, id: 42, version: 1 } });
    }
    if (url.pathname === '/api/campaigns' && route.request().method() === 'GET') {
      historicalRequests++;
      if (failHistory && historicalRequests === 1) return route.fulfill({ status: 500 });
      if (holdHistory && historicalRequests === 1) {
        holdHistory.started.resolve();
        await holdHistory.release.promise;
        await list(route, fixture).catch(error => {
          if (!/cancel|abort|invalid interception|already handled/i.test(String(error))) throw error;
        }).finally(holdHistory.finished.resolve);
        return;
      }
      return list(route, fixture);
    }
    if (url.pathname === '/api/campaigns/page') {
      const token = url.searchParams.get('before');
      const limit = Number(url.searchParams.get('limit') ?? 50);
      assert.equal(limit, 50);
      if (token === '191' && failNextPage) {
        failNextPage = false;
        lists.push({ before: token, kind: 'failed' });
        return route.fulfill({ status: 503 });
      }
      const results = token === null ? fixture : fixture.filter(row => row.id < Number(token));
      const items = results.slice(0, limit);
      return list(route, { items, nextBefore: results.length > limit ? items.at(-1).id : null }, token);
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto(base.href);
  const cards = page.locator('.campaign-list > li');
  await cards.first().waitFor();
  return { page, cards, lists, writes, historicalRequests: () => historicalRequests };
}

async function openDraft(page) {
  await page.getByRole('button', { name: /^(AI로 등록|스크린샷으로 등록)$/ }).click();
  await page.getByRole('button', { name: '텍스트', exact: true }).click();
  await page.getByLabel('문자 내용').fill('fixture 대상 신청');
  await page.getByRole('button', { name: '분석하고 검토하기', exact: true }).click();
  await page.getByRole('heading', { name: 'AI 초안 확인', exact: true }).waitFor();
}

async function loadAll(screen, expectedNames) {
  const { page, cards } = screen;
  const more = page.getByRole('button', { name: '이전 체험단 더 보기', exact: true });
  await more.click();
  await page.getByRole('alert').getByText('이전 체험단을 불러오지 못했어요.').waitFor();
  assert.equal(await cards.count(), expectedNames[0].length);
  await page.getByRole('button', { name: '이전 체험단 다시 불러오기', exact: true }).click();
  for (let index = 1; index < expectedNames.length; index++) {
    if (index > 1) await more.click();
    const names = expectedNames[index];
    await page.waitForFunction(rows => document.querySelectorAll('.campaign-list > li').length === rows, names.length);
    assert.deepEqual(await cards.locator('h2').allTextContents(), names);
  }
  assert.equal(await more.count(), 0);
  assert.deepEqual(screen.lists.filter(result => result.before === '191').map(result => result.kind), ['failed', 'page']);
}

try {
  const initial = await screen();
  const initialRows = await initial.cards.count();
  const initialBytes = initial.lists[0].bytes;
  const initialFullRequests = initial.historicalRequests();
  if (mode === 'baseline') {
    assert.equal(initialRows, 240);
    assert.equal(initial.lists[0].kind, 'full');
  } else {
    assert.equal(initialRows, 50);
    assert.equal(initial.lists[0].kind, 'page');
    assert.equal(initialFullRequests, 0);
    const { page } = initial;
    await page.getByRole('button', { name: '체험단 등록', exact: true }).click();
    await page.getByLabel('체험단 이름').fill('합성 수동 작성');
    await page.getByRole('button', { name: '취소', exact: true }).click();
    assert.equal(initial.historicalRequests(), 0);
    await loadAll(initial, [50, 100, 150, 200, 240].map(size => fixture.slice(0, size).map(row => row.name)));
    assert.equal(initial.historicalRequests(), 0);
  }

  const matches = await screen({ failHistory: mode === 'candidate' });
  await openDraft(matches.page);
  const match = matches.page.getByRole('region', { name: '기존 등록 확인' });
  if (mode === 'candidate') {
    await matches.page.getByRole('alert').getByText('이전 체험단에서 이름을 확인하지 못했어요.').waitFor();
    await matches.page.getByRole('button', { name: '이전 체험단 다시 확인', exact: true }).click();
  }
  await match.getByRole('button').waitFor();
  assert.match(await match.getByRole('button').innerText(), /대상/);

  if (mode === 'candidate') {
    assert.equal(await matches.cards.count(), 50);
    await match.getByRole('button').click();
    await matches.page.getByLabel('체험단 이름').fill('합성 동명 수정 42');
    await matches.page.getByRole('button', { name: '저장', exact: true }).click();
    await matches.page.getByRole('heading', { name: '합성 동명 수정 42', exact: true }).waitFor();
    assert.deepEqual(matches.writes, [42]);
    await loadAll(matches, [50, 100, 150, 200, 240].map(size =>
      fixture.slice(0, size).map(row => row.id === 42 ? '합성 동명 수정 42' : row.name)
        .concat(size < 200 ? ['합성 동명 수정 42'] : [])));
    assert.equal(await matches.page.getByRole('heading', { name: '합성 동명 수정 42', exact: true }).count(), 1);

    const hold = { started: Promise.withResolvers(), release: Promise.withResolvers(), finished: Promise.withResolvers() };
    const cancelled = await screen({ holdHistory: hold });
    await openDraft(cancelled.page);
    await hold.started.promise;
    assert.equal(await cancelled.page.getByRole('button', { name: '저장', exact: true }).isDisabled(), true);
    await cancelled.page.getByRole('button', { name: '취소', exact: true }).click();
    await openDraft(cancelled.page);
    await cancelled.page.waitForFunction(() => [...document.querySelectorAll('button')]
      .some(button => button.textContent === '저장' && !button.disabled));
    hold.release.resolve();
    await hold.finished.promise;
    await cancelled.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await cancelled.page.getByRole('region', { name: '기존 등록 확인' }).count(), 0);
    assert.equal(cancelled.historicalRequests(), 2);
  }

  console.log(JSON.stringify({ mode, viewport: 390, fixtureRows: fixture.length, initialRows, initialBytes,
    historicalMatch: true, fullRequestsAtInitial: initialFullRequests, allRowsReached: mode === 'candidate' ? 240 : null }));
} finally {
  await browser.close();
}
