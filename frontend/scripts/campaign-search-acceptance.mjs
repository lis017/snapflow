import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const base = new URL(process.env.SMOKE_BASE_URL);
assert.equal(base.protocol, 'http:');
assert.equal(base.hostname, '127.0.0.1');
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
const replay = JSON.parse(readFileSync(new URL('./fixtures/campaign-search-replay.json', import.meta.url), 'utf8'));
let requests = 0;
let writes = 0;
let detailReads = 0;
let releaseDelayedSearch;
const tag = 'synthetic-edit-tag';
replay.campaign.editTag = tag;

try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  page.setDefaultTimeout(8_000);
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { email: 'fixture@example.test' } });
    if (path === '/api/auth/csrf') return route.fulfill({ json: { headerName: 'X-Fixture', token: 'synthetic' } });
    if (path === '/api/campaigns/page') return route.fulfill({ json: { items: [], nextBefore: null } });
    if (path === '/api/campaigns/search') {
      assert.equal(request.method(), 'POST');
      assert.equal(request.postDataJSON().query, replay.query);
      requests++;
      if (requests === 6) await new Promise(resolve => { releaseDelayedSearch = resolve; });
      if (requests === 1) return route.fulfill({ status: replay.searchFailureStatus });
      const fallback = requests === 3;
      return route.fulfill({ json: {
        matches: requests === 5 ? [] : [fallback ? { campaign: replay.fallbackCampaign, matchedBranches: [2] }
          : { campaign: replay.campaign, matchedBranches: [1] }],
        mode: fallback ? replay.fallbackMode : replay.plannedMode, filters: fallback ? replay.fallbackFilters : replay.branches,
        failedBranches: fallback || requests === 5 ? [] : replay.failedBranches, limited: false,
      } });
    }
    if (path === '/api/campaigns/' + replay.campaign.id && request.method() === 'GET') {
      detailReads++;
      if (detailReads === 1) return route.fulfill({ status: 404 });
      if (detailReads === 2) return route.fulfill({ json: { ...replay.campaign, editTag: 'changed-edit-tag' } });
      return route.fulfill({ json: replay.campaign });
    }
    if (path === '/api/campaigns/' + replay.campaign.id && request.method() === 'PUT') {
      writes++;
      assert.equal(request.headers()['if-match'], '"' + tag + '"');
      assert.equal(request.headers()['x-fixture'], 'synthetic');
      return route.fulfill({ json: { ...replay.campaign, ...request.postDataJSON(), version: 1 } });
    }
    if (request.method() !== 'GET') writes++;
    return route.fulfill({ status: 404 });
  });

  await page.goto(base.href);
  const search = page.getByRole('region', { name: '체험단 일정 검색' });
  await search.getByLabel('체험단 일정 검색').fill(replay.query);
  const submit = search.getByRole('button', { name: '검색', exact: true });
  await submit.click();
  await search.getByRole('alert').getByText('일정을 검색하지 못했습니다.', { exact: false }).waitFor();
  await submit.click();
  await search.getByRole('alert').getByText('일부 조건을 조회하지 못했습니다.', { exact: false }).waitFor();
  await search.getByText('일치 조건 카페 · 선정', { exact: false }).waitFor();
  await submit.click();
  await search.getByRole('status').getByText('이름으로 검색', { exact: false }).waitFor();
  await search.getByRole('button', { name: '합성 디저트 · 신청' }).waitFor();
  assert.equal(await search.getByRole('button', { name: '합성 카페 · 선정' }).count(), 0);
  await submit.click();
  const choose = search.getByRole('button', { name: '합성 카페 · 선정' });
  await choose.click();
  await search.getByText('일정을 확인할 수 없습니다. 다시 검색해 주세요.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: '체험단 수정', exact: true }).count(), 0);
  await choose.click();
  await search.getByText('검색한 뒤 일정이 변경되었습니다. 다시 검색해 주세요.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('heading', { name: '체험단 수정', exact: true }).count(), 0);
  await choose.click();
  await search.getByRole('region', { name: '일정 확인' }).waitFor();
  assert.equal(writes, 0);
  await search.getByRole('button', { name: '수정 준비' }).click();
  await page.getByLabel('체험단 이름', { exact: true }).waitFor();
  assert.equal(requests, 4);
  assert.equal(writes, 0);
  await page.getByLabel('체험단 이름', { exact: true }).fill('수정한 합성 일정');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('저장했습니다.', { exact: true }).waitFor();
  assert.equal(await search.getByRole('button', { name: '합성 카페 · 선정' }).count(), 0);
  assert.equal(writes, 1);
  await search.getByLabel('체험단 일정 검색').fill(replay.query);
  await submit.click();
  await search.getByRole('button', { name: '직접 등록 준비' }).click();
  await page.getByLabel('체험단 이름', { exact: true }).waitFor();
  assert.equal(detailReads, 3);
  assert.equal(writes, 1);
  await page.getByRole('button', { name: '취소', exact: true }).click();
  await search.getByLabel('체험단 일정 검색').fill(replay.query);
  const pendingSearch = page.waitForRequest(request => new URL(request.url()).pathname === '/api/campaigns/search');
  await submit.click();
  await pendingSearch;
  await page.waitForFunction(() => document.body.textContent.includes('검색 중…'));
  await page.getByRole('button', { name: '계정 관리' }).click();
  await search.waitFor({ state: 'hidden' });
  releaseDelayedSearch?.();
  await page.getByRole('button', { name: '내 체험단' }).click();
  await search.waitFor();
  assert.equal(await search.getByLabel('체험단 일정 검색').inputValue(), '');
  assert.equal(await choose.count(), 0);
  assert.equal(writes, 1);
  console.log('CAMPAIGN_SEARCH_UI full_failure=1 retried=1 partial_results=1 search_writes=0 explicit_write=1 stale_results=0 denied=1 version_changed=1 direct_draft=1');
} finally {
  releaseDelayedSearch?.();
  await browser.close();
}
