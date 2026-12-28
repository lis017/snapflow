import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = process.argv[2];
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
const callbackPath = '/api/campaigns/blog-draft/openrouter/callback';
const password = 'synthetic-password';
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
const context = await browser.newContext({
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'ko-KR',
  serviceWorkers: 'block',
});

async function post(path, data) {
  const token = await (await context.request.get(base + '/api/auth/csrf')).json();
  return context.request.post(base + '/api' + path, { headers: { [token.headerName]: token.token }, data });
}

try {
  let authorizationRequests = 0;
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === base) return route.continue();
    if (url.origin === 'https://openrouter.ai' && url.pathname === '/auth') {
      authorizationRequests++;
      const callback = new URL(url.searchParams.get('callback_url'));
      assert.equal(callback.href, 'https://snapflow.example.test' + callbackPath);
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      const query = new URLSearchParams({ code: 'fixture-browser-code', state: url.searchParams.get('state') });
      // Simulate the provider's top-level return to our loopback test server without external requests.
      return route.fulfill({ status: 303, headers: { location: base + callbackPath + '?' + query } });
    }
    return route.abort();
  });

  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.goto(base);
  const email = 'router-mobile@example.test';
  assert.equal((await post('/auth/register', { email, password })).status(), 201);
  await page.getByLabel('이메일', { exact: true }).fill(email);
  await page.getByLabel('비밀번호', { exact: true }).fill(password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await page.getByRole('heading', { name: '내 체험단' }).waitFor();
  const campaignResponse = await post('/campaigns', { name: 'OpenRouter 합성 일정', status: 'SELECTED' });
  assert.equal(campaignResponse.status(), 201);
  await page.reload();
  const openDraft = () => page.getByRole('button', { name: '블로그 초안 만들기', exact: true }).click();
  const submit = page.getByRole('button', { name: '초안 생성', exact: true });

  await openDraft();
  assert.equal(await submit.isDisabled(), true);
  await page.getByRole('button', { name: 'OpenRouter 연결', exact: true }).click();
  await page.getByText('OpenRouter에 연결했어요. 체험단 카드에서 블로그 초안을 만들 수 있어요.').waitFor();
  assert.equal(authorizationRequests, 1);
  assert.equal(page.url(), base + '/');
  await openDraft();
  await page.getByText(/초안 생성을 위해 OpenRouter로 전송돼요/).waitFor();
  await page.getByLabel('내 글 문체 예시').fill('합성 문체 예시');
  await page.getByLabel('이번 체험 메모').fill('합성 방문 메모');
  await submit.click();
  const title = page.getByLabel('초안 제목');
  await title.waitFor();
  assert.equal(await title.inputValue(), '합성 제목');
  await title.fill('편집한 합성 제목');
  await page.getByRole('button', { name: 'OpenRouter 연결 해제', exact: true }).click();
  await page.getByText('OpenRouter 연결을 해제했어요.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '새 초안 만들기', exact: true }).isDisabled(), true);
  assert.equal(await title.inputValue(), '편집한 합성 제목');

  const state = await page.evaluate(() => ({
    width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth,
    containsCredential: [document.documentElement.outerHTML, ...Object.values(localStorage),
      ...Object.values(sessionStorage)].some((value) => value.includes('fixture-account-credential-only')),
  }));
  assert.deepEqual(state, { width: 390, scrollWidth: 390, containsCredential: false });
  console.log('BLOG_OPENROUTER_MOBILE viewport=390 overflow_px=0 connected=true draft_editable=true disconnected=true credential_visible=false');
} finally {
  await context.close();
  await browser.close();
}
