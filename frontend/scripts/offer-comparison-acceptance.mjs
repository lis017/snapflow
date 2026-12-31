import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/offer-comparison.json', import.meta.url), 'utf8'));
const base = new URL(process.env.SMOKE_BASE_URL);
assert.equal(base.protocol, 'http:');
assert.equal(base.hostname, '127.0.0.1');
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
const evidence = (quote) => ({ quote });
const supported = (value, quote) => ({ value, state: 'SUPPORTED', evidence: [evidence(quote)] });
const unknown = { value: null, state: 'MISSING', evidence: [] };
let compares = 0;
let writes = 0;
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  page.setDefaultTimeout(8_000);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { email: 'fixture@example.test' } });
    if (path === '/api/auth/csrf') return route.fulfill({ json: { headerName: 'X-Fixture', token: 'synthetic' } });
    if (path === '/api/campaigns/page') return route.fulfill({ json: { items: [], nextBefore: null } });
    if (path === '/api/campaigns/offer-comparison') {
      assert.equal(request.method(), 'POST');
      assert.deepEqual(request.postDataJSON(), fixture);
      compares++;
      if (compares === 1) return route.fulfill({ status: 429 });
      const [one, two] = fixture.offers;
      return route.fulfill({ json: { offers: [
        { number: 1, name: one.name, costWon: supported(12000, one.source.split('\n')[0]),
          deadline: supported('2026-12-31', one.source.split('\n')[1]),
          requirement: supported('사진 리뷰 1건', one.source.split('\n')[2]) },
        { number: 2, name: two.name, costWon: { value: null, state: 'CONFLICT',
          evidence: two.source.split('\n').slice(0, 2).map(evidence) }, deadline: unknown, requirement: unknown },
      ] } });
    }
    if (request.method() !== 'GET') writes++;
    return route.fulfill({ status: 404 });
  });
  await page.goto(base.href);
  await page.getByText('체험단 공지 비교', { exact: true }).click();
  for (const [index, offer] of fixture.offers.entries()) {
    const fields = page.getByRole('group', { name: `공지 ${index + 1}`, exact: true });
    await fields.getByLabel('이름', { exact: true }).fill(offer.name);
    await fields.getByLabel('공지 내용', { exact: true }).fill(offer.source);
  }
  const submit = page.getByRole('button', { name: '공지 비교', exact: true });
  const firstName = page.getByRole('group', { name: '공지 1', exact: true }).getByLabel('이름', { exact: true });
  await firstName.fill('   ');
  await submit.click();
  await page.getByText('공백만으로 입력할 수 없습니다.', { exact: false }).waitFor();
  assert.equal(compares, 0);
  await firstName.fill(fixture.offers[0].name);
  const firstSource = page.getByRole('group', { name: '공지 1', exact: true }).getByLabel('공지 내용', { exact: true });
  await firstSource.fill(fixture.offers[0].source + '합'.repeat(2400) + '\n본인 부담금: 5,000원');
  await page.getByText('공지 전체가 2,400자를 넘습니다.', { exact: false }).waitFor();
  assert.equal(await page.getByRole('button', { name: '공지 비교', exact: true }).isDisabled(), true);
  assert.equal(compares, 0);
  await firstSource.fill(fixture.offers[0].source);
  await submit.click();
  await page.getByRole('alert').getByText('비교 요청이 많습니다.', { exact: false }).waitFor();
  await submit.click();
  const result = page.getByRole('region', { name: '공지 비교 결과' });
  await result.getByText('본인 부담금: 12,000원', { exact: false }).waitFor();
  await result.getByText('서로 다른 조건 확인 필요', { exact: false }).waitFor();
  await page.getByRole('group', { name: '공지 1', exact: true }).getByLabel('이름', { exact: true }).fill('새 안내');
  assert.equal(await result.count(), 0);
  assert.equal(compares, 2);
  assert.equal(writes, 0);
  console.log('OFFER_COMPARISON_UI saturated=1 retried=1 oversize_rejected=1 conflicts=1 stale_results=0 writes=0');
} finally {
  await browser.close();
}
