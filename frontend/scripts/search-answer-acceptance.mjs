import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const partial = JSON.parse(readFileSync(new URL('./fixtures/search-answer-partial.json', import.meta.url), 'utf8'));
const base = new URL(process.env.SMOKE_BASE_URL);
assert.equal(base.hostname, '127.0.0.1');
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
let releaseDelayedComparison;
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8000);
  let questions = 0;
  let followUps = 0;
  let slotReads = 0;
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { email: 'fixture@example.test' } });
    if (path === '/api/auth/csrf') return route.fulfill({ json: { headerName: 'X-Fixture', token: 'synthetic' } });
    if (path === '/api/campaigns/page') return route.fulfill({ json: { items: [], nextBefore: null } });
    if (path === '/api/campaigns/search-answer/availability') return route.fulfill({ json: { enabled: true } });
    if (path === '/api/campaigns/search-answer') {
      assert.equal(request.method(), 'POST');
      const body = request.postDataBuffer().toString('utf8');
      assert.match(body, /name="consent"\s+true/);
      assert.match(body, /name="image"; filename="fixture.png"/);
      questions++;
      if (questions === 1) return route.fulfill({ status: 429 });
      return route.fulfill({ json: partial });
    }
    if (path === '/api/campaigns/search-answer/follow-up') {
      assert.equal(request.method(), 'POST');
      assert.equal(request.headers()['x-fixture'], 'synthetic');
      followUps++;
      const {tool, arguments: args} = request.postDataJSON();
      if (tool === 'compare') {
        assert.equal(args.criterion, '방문 조건');
        assert.deepEqual(args.candidates.map(candidate => candidate.evidence), ['평일 한정', '주말 가능']);
        if (followUps === 1) return route.fulfill({ status: 503 });
        if (followUps === 3) await new Promise(resolve => { releaseDelayedComparison = resolve; });
        return route.fulfill({ json: { tool, ...args } });
      }
      if (tool === 'place') {
        return route.fulfill({ json: { tool, ...args, mapUrl: 'https://map.naver.com/p/search/fixture' } });
      }
      assert.equal(tool, 'reservation');
      assert.deepEqual(args, { name: '합성 카페', address: '합성 주소', date: '2026-12-30', partySize: 2, consent: true });
      if (++slotReads > 1) return route.fulfill({ json: { tool, status: 'unconfigured', asOf: null, slots: [] } });
      return route.fulfill({ json: { tool, status: 'available', zone: 'Asia/Seoul', asOf: '2026-12-28T00:00:00Z',
        slots: [{ start: '2026-12-30T14:00:00+09:00', expiresAt: '2026-12-28T00:00:02Z' }] } });
    }
    assert.equal(request.method(), 'GET');
    return route.fulfill({ status: 404 });
  });
  await page.goto(base.href);
  await page.getByText('웹·이미지 질문 검색', { exact: true }).click();
  await page.getByLabel('검색 질문').fill('사진 속 화분의 관리법은?');
  await page.getByLabel('참고 이미지 (선택)').setInputFiles({
    name:'fixture.png', mimeType:'image/png', buffer:Buffer.from('synthetic'),
  });
  const submit = page.getByRole('button', { name: '출처와 함께 검색' });
  assert.equal(await submit.isDisabled(), true);
  await page.getByRole('checkbox', { name: /Gemini에/ }).check();
  await submit.click();
  await page.getByRole('alert').getByText('검색 한도에 도달했습니다.', {exact:false}).waitFor();
  await submit.click();
  const answer = page.getByRole('region', { name: '웹·이미지 검색 답변' });
  await answer.locator('p').filter({hasText:'합성 관리법'}).waitFor();
  assert.equal(await answer.getByRole('link', {name:'출처 1'}).getAttribute('href'), '#answer-source-1');
  assert.equal(await answer.getByRole('link', {name:'이미지 열기'}).getAttribute('href'), 'https://example.test/photo');
  assert.equal(questions, 2);
  await answer.getByRole('button', { name: '후보 조건 비교 준비' }).click();
  assert.equal(followUps, 0);
  const followUp = page.locator('details').filter({ has: page.getByText('비교·장소·예약 확인', { exact: true }) });
  await followUp.getByLabel('비교 항목').fill('방문 조건');
  await followUp.getByLabel('첫 후보 이름').fill('후보 A');
  await followUp.getByLabel('첫 후보 자료').fill('평일 한정');
  await followUp.getByLabel('두 번째 후보 이름').fill('후보 B');
  await followUp.getByLabel('두 번째 후보 자료').fill('주말 가능');
  const compare = followUp.getByRole('button', { name: '후보 조건 비교' });
  await compare.click();
  await followUp.getByRole('alert').waitFor();
  await compare.click();
  await followUp.getByRole('region', { name: '입력 자료 비교' }).getByText('주말 가능').waitFor();
  const pendingComparison = page.waitForRequest(request => new URL(request.url()).pathname === '/api/campaigns/search-answer/follow-up');
  await compare.click();
  await pendingComparison;
  await followUp.getByText('확인 중…', { exact: true }).waitFor();
  await page.getByLabel('검색 질문').fill('다른 검색 질문');
  releaseDelayedComparison?.();
  await followUp.getByText('비교·장소·예약 확인', { exact: true }).click();
  assert.equal(await followUp.getByRole('region', { name: '입력 자료 비교' }).count(), 0);
  await followUp.getByLabel('확인할 항목').selectOption('place');
  await followUp.getByLabel('장소 이름').fill('합성 카페');
  await followUp.getByLabel('주소 또는 지역').fill('합성 주소');
  await followUp.getByRole('button', { name: '지도에서 장소 찾기' }).click();
  assert.equal(await followUp.getByRole('link', { name: '네이버 지도에서 검색 결과 열기' }).getAttribute('href'),
    'https://map.naver.com/p/search/fixture');
  await followUp.getByLabel('확인할 항목').selectOption('reservation');
  await followUp.getByLabel('방문 날짜').fill('2026-12-30');
  await followUp.getByRole('checkbox', { name: /예약 공급자에/ }).check();
  const checkSlots = followUp.getByRole('button', { name: '예약 가능 시간 확인' });
  await checkSlots.click();
  await followUp.getByText('2026-12-30 14:00', { exact: true }).waitFor();
  await followUp.getByText(/조회한 시간이 만료되었습니다/).waitFor();
  await checkSlots.click();
  await followUp.getByText(/예약 공급자가 연결되지 않아/).waitFor();
  assert.equal(followUps, 6);
  assert.equal(questions, 2);
  await page.getByLabel('검색 질문').fill('새 질문');
  assert.equal(await answer.count(), 0);
  assert.equal(await page.getByLabel('참고 이미지 (선택)').inputValue(), '');
  assert.equal(await submit.isDisabled(), true);
  console.log('SEARCH_ANSWER_UI image=1 consent=1 retry=1 partial=1 citations=1 stale=0 writes=0');
} finally {
  releaseDelayedComparison?.();
  await browser.close();
}
