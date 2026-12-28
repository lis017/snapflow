import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const partial = JSON.parse(readFileSync(new URL('./fixtures/search-answer-partial.json', import.meta.url), 'utf8'));
const base = new URL(process.env.SMOKE_BASE_URL);
assert.equal(base.hostname, '127.0.0.1');
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8000);
  let questions = 0;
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
  await page.getByLabel('검색 질문').fill('새 질문');
  assert.equal(await answer.count(), 0);
  assert.equal(await page.getByLabel('참고 이미지 (선택)').inputValue(), '');
  assert.equal(await submit.isDisabled(), true);
  console.log('SEARCH_ANSWER_UI image=1 consent=1 retry=1 partial=1 citations=1 stale=0 writes=0');
} finally {
  await browser.close();
}
