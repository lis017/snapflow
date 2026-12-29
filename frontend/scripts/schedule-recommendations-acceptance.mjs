import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = new URL(process.env.SMOKE_BASE_URL);
assert.equal(base.protocol, 'http:');
assert.equal(base.hostname, '127.0.0.1');
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
const requested = [];
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  page.setDefaultTimeout(8_000);
  await page.clock.install({ time: new Date('2026-12-31T15:01:00Z') });
  let serverDayChanged = false;
  let releaseRefresh;
  const refreshPaused = new Promise(resolve => { releaseRefresh = resolve; });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    assert.equal(request.method(), 'GET');
    if (url.pathname === '/api/auth/me') return route.fulfill({ json: { email: 'fixture@example.test' } });
    if (url.pathname === '/api/campaigns/page') return route.fulfill({ json: { items: [], nextBefore: null } });
    if (url.pathname === '/api/campaigns/email-reminders') return route.fulfill({ json: { enabled: false } });
    if (url.pathname === '/api/campaigns/schedule') return route.fulfill({ json: [{
      campaignId: 6, campaignName: '합성 월간 일정', status: 'SELECTED', type: 'VISIT',
      date: url.searchParams.get('month') + '-01',
    }] });
    if (url.pathname === '/api/campaigns/recommendations') {
      requested.push(url.searchParams.get('theme'));
      if (requested.length === 1) return route.fulfill({ status: 503 });
      if (requested.length === 4) await refreshPaused;
      return route.fulfill({ json: {
        asOf: serverDayChanged ? '2027-01-01' : '2026-12-31',
        through: serverDayChanged ? '2027-01-07' : '2027-01-06',
        refreshAfterMs: serverDayChanged ? 86_400_000 : 60_000,
        status: requested.length === 2 ? 'partial' : 'complete',
        title: '이번 주 먼저 챙길 일정',
        description: '가까운 일정부터 확인하세요.',
        items: requested.at(-1) === 'VISIT' ? [] : [{
          campaignId: 5, name: '합성 리뷰 일정', theme: 'REVIEW', date: '2026-12-31', daysRemaining: 0,
        }],
      } });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto(base.href);
  await page.getByRole('button', { name: '월간 일정', exact: true }).click();
  await page.getByRole('heading', { name: '월간 일정' }).waitFor();
  const region = page.getByRole('region', { name: '앞으로 7일 먼저 확인할 일정' });
  await region.getByRole('alert').waitFor();
  await page.getByText('합성 월간 일정', { exact: true }).waitFor();
  await region.getByRole('button', { name: '추천 다시 받기' }).click();
  await region.getByText('합성 리뷰 일정').waitFor();
  await region.getByRole('alert').getByText('일부 추천을 불러오지 못했습니다. 확인한 일정을 표시합니다.').waitFor();
  await region.getByRole('heading', { name: '이번 주 먼저 챙길 일정' }).waitFor();
  await region.getByText('리뷰 마감 · 2026-12-31 (오늘)', { exact: true }).waitFor();
  await region.getByLabel('추천 종류').selectOption('VISIT');
  await region.getByRole('status').getByText('해당 기간에 추천할 일정이 없습니다.', { exact: true }).waitFor();
  await page.getByRole('heading', { name: '월간 일정' }).waitFor();
  await page.getByText('합성 월간 일정', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => new Date().getUTCHours()), 15);
  await page.clock.setSystemTime(new Date('2026-12-31T15:10:00Z'));
  await Promise.all([
    page.waitForRequest(request => request.url().includes('/campaigns/recommendations?theme=VISIT')),
    page.evaluate(() => window.dispatchEvent(new Event('focus'))),
  ]);
  try {
    assert.equal(await region.getByText('2026-12-31 ~ 2027-01-06 · 날짜가 가까운 일정순', { exact: true }).isVisible(), true);
    assert.equal(await region.getByText('추천을 불러오는 중…', { exact: true }).isVisible(), false);
  } catch (error) {
    releaseRefresh();
    throw error;
  }
  await Promise.all([
    page.waitForResponse(response => response.url().includes('/campaigns/recommendations?theme=VISIT')),
    Promise.resolve().then(() => releaseRefresh()),
  ]);
  serverDayChanged = true;
  await page.clock.fastForward(60_000);
  await region.getByText('2027-01-01 ~ 2027-01-07 · 날짜가 가까운 일정순', { exact: true }).waitFor();
  assert.deepEqual(requested, ['ALL', 'ALL', 'VISIT', 'VISIT', 'VISIT']);
  console.log('SCHEDULE_RECOMMENDATIONS_UI fallback=1 retry=1 theme=1 partial=1 generated_copy=1 clock_jump=1 midnight_refresh=1 writes=0');
} finally {
  await browser.close();
}
