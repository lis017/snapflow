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

  const prepare = page.getByRole('button', { name: 'OpenRouter 연결', exact: true });
  const approvalLink = page.getByRole('link', { name: '새 탭에서 OpenRouter 승인' });
  const checkConnection = page.getByRole('button', { name: '연결 확인', exact: true });
  const example = page.getByLabel('내 글 문체 예시');
  const notes = page.getByLabel('이번 체험 메모');
  const startEndpoint = base + '/api/campaigns/blog-draft/openrouter';

  await openDraft();
  async function holdConnectionResponse(method) {
    // Let the real server handle the request, then control when application code sees the response.
    await page.evaluate(({ endpoint, method }) => {
      const originalFetch = window.fetch;
      const { promise: gate, resolve: release } = Promise.withResolvers();
      const held = { ready: false, finished: false, release };
      window.heldBlogConnection = held;
      window.fetch = async function (input, options) {
        const response = await originalFetch.call(window, input, options);
        if (options?.method === method && new URL(input, location.href).href === endpoint) {
          window.fetch = originalFetch;
          held.ready = true;
          await gate;
          held.finished = true;
        }
        return response;
      };
    }, { endpoint: startEndpoint, method });
    return {
      waitUntilReady: () => page.waitForFunction(() => window.heldBlogConnection.ready),
      release: () => page.evaluate(() => window.heldBlogConnection.release()),
      waitUntilFinished: () => page.waitForFunction(() => window.heldBlogConnection.finished),
    };
  }

  const closeDraft = () => page.getByRole('button', { name: '블로그 초안 닫기', exact: true }).click();
  const delayedStart = await holdConnectionResponse('POST');
  await prepare.click();
  await delayedStart.waitUntilReady();
  await closeDraft();
  await delayedStart.release();
  await delayedStart.waitUntilFinished();
  await openDraft();
  assert.equal(await approvalLink.count(), 0);
  assert.equal(authorizationRequests, 0);
  assert.equal(page.url(), base + '/');

  assert.equal(await submit.isDisabled(), true);
  await page.getByText(/OpenRouter로 전송돼요/).waitFor();
  await example.fill('합성 문체 예시');
  await notes.fill('합성 방문 메모');
  await prepare.click();
  await approvalLink.waitFor();
  await checkConnection.click();
  await page.getByText(/아직 연결되지 않았어요/).waitFor();

  async function approveInNewTab(expectedRequestCount) {
    const [approval] = await Promise.all([context.waitForEvent('page'), approvalLink.click()]);
    await approval.getByText('OpenRouter에 연결했어요. 체험단 카드에서 블로그 초안을 만들 수 있어요.').waitFor();
    assert.equal(await approval.evaluate(() => window.opener), null);
    await approval.close();
    await checkConnection.click();
    await page.getByText('OpenRouter에 연결했어요.', { exact: true }).waitFor();
    assert.equal(authorizationRequests, expectedRequestCount);
    assert.equal(page.url(), base + '/');
    assert.equal(await example.inputValue(), '합성 문체 예시');
    assert.equal(await notes.inputValue(), '합성 방문 메모');
  }

  await approveInNewTab(1);
  await submit.click();
  const title = page.getByLabel('초안 제목');
  await title.waitFor();
  assert.equal(await title.inputValue(), '합성 제목');
  await title.fill('편집한 합성 제목');
  await page.getByRole('button', { name: 'OpenRouter 연결 해제', exact: true }).click();
  await page.getByText('OpenRouter 연결을 해제했어요.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '새 초안 만들기', exact: true }).isDisabled(), true);
  assert.equal(await title.inputValue(), '편집한 합성 제목');

  await prepare.click();
  await approveInNewTab(2);
  assert.equal(await title.inputValue(), '편집한 합성 제목');

  const delayedDisconnect = await holdConnectionResponse('DELETE');
  await page.getByRole('button', { name: 'OpenRouter 연결 해제', exact: true }).click();
  await delayedDisconnect.waitUntilReady();
  const availabilityEndpoint = base + '/api/campaigns/blog-draft/availability';
  await page.route(availabilityEndpoint, (route) => route.fulfill({ status: 503 }));
  await closeDraft();
  const failedAvailability = page.waitForResponse((response) =>
    response.url() === availabilityEndpoint && response.status() === 503);
  await openDraft();
  await (await failedAvailability).finished();
  const retryStatus = page.getByRole('button', { name: '연결 상태 다시 확인' });
  await retryStatus.waitFor();
  await notes.fill('합성 방문 메모');
  assert.equal(await submit.isDisabled(), true);
  await page.unroute(availabilityEndpoint);
  await retryStatus.click();
  await page.getByText('아직 연결되지 않았어요. OpenRouter 연결을 시작해 주세요.').waitFor();
  await prepare.waitFor();
  assert.equal(await checkConnection.isVisible(), true);
  await prepare.click();
  await approvalLink.waitFor();
  await approveInNewTab(3);
  await delayedDisconnect.release();
  await delayedDisconnect.waitUntilFinished();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await submit.isEnabled(), true);

  await page.getByRole('button', { name: 'OpenRouter 연결 해제', exact: true }).click();
  await page.getByText('OpenRouter 연결을 해제했어요.', { exact: true }).waitFor();
  await closeDraft();
  let releaseConnection;
  let connectionStarted;
  const delayedConnection = new Promise(resolve => { releaseConnection = resolve; });
  const startedConnection = new Promise(resolve => { connectionStarted = resolve; });
  const connectPath = base + '/api/campaigns/blog-draft/openrouter?photo=true';
  await page.route(connectPath, async (route) => {
    connectionStarted();
    await delayedConnection;
    await route.fulfill({ json: { url: 'https://openrouter.ai/auth' } }).catch(() => {});
  }, { times: 1 });
  await page.getByRole('button', { name: '스크린샷으로 등록', exact: true }).click();
  await page.getByRole('button', { name: '내 OpenRouter 무료 계정 연결', exact: true }).click();
  await startedConnection;
  const abortedConnection = page.waitForEvent('requestfailed', request => request.url() === connectPath);
  await page.getByRole('button', { name: '직접 등록', exact: true }).click();
  await abortedConnection;
  releaseConnection();
  await page.getByRole('button', { name: '취소', exact: true }).click();
  assert.equal(authorizationRequests, 3);

  await page.getByRole('button', { name: '스크린샷으로 등록', exact: true }).click();
  await page.getByRole('button', { name: '내 OpenRouter 무료 계정 연결', exact: true }).click();
  await page.getByLabel('내 OpenRouter 무료 한도로 사진 분석').waitFor();
  await page.getByText(/악용 방지 목적으로 보관될 수 있습니다/).waitFor();
  const freePhoto = page.getByLabel('내 OpenRouter 무료 한도로 사진 분석');
  assert.equal(await freePhoto.isChecked(), false);
  await freePhoto.check();
  assert.equal(authorizationRequests, 4);
  const photo = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 100;
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  const upload = () => page.getByLabel('사진 선택하고 분석').setInputFiles({
    name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(photo),
  });
  await upload();
  await page.getByText('OpenRouter 무료 사용 한도에 도달했습니다. 나중에 다시 시도해 주세요.').waitFor();
  await upload();
  const name = page.getByLabel('체험단 이름', { exact: true });
  await name.waitFor();
  assert.equal(await name.inputValue(), 'Synthetic campaign');
  const campaigns = await (await context.request.get(base + '/api/campaigns')).json();
  assert.equal(JSON.stringify(campaigns).includes('Synthetic campaign'), false);
  await page.getByLabel('상태', { exact: true }).selectOption('APPLIED');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('저장했습니다.', { exact: true }).waitFor();
  const saved = await (await context.request.get(base + '/api/campaigns')).json();
  assert.equal(JSON.stringify(saved).includes('Synthetic campaign'), true);

  await page.getByRole('button', { name: '스크린샷으로 등록', exact: true }).click();
  const useAccount = page.getByLabel('내 OpenRouter 무료 한도로 사진 분석');
  await useAccount.waitFor();
  assert.equal(await useAccount.isChecked(), false);
  await page.getByRole('button', { name: 'OpenRouter 연결 해제', exact: true }).click();
  await page.getByRole('button', { name: '내 OpenRouter 무료 계정 연결', exact: true }).waitFor();

  const state = await page.evaluate(() => ({
    width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth,
    containsCredential: [document.documentElement.outerHTML, ...Object.values(localStorage),
      ...Object.values(sessionStorage)].some((value) => value.includes('fixture-account-credential-only')),
  }));
  assert.deepEqual(state, { width: 390, scrollWidth: 390, containsCredential: false });
  console.log('BLOG_OPENROUTER_MOBILE viewport=390 overflow_px=0 connected=true draft_editable=true disconnected=true credential_visible=false photo_limit_recovery=true photo_saved_after_review=true');
} finally {
  await context.close();
  await browser.close();
}
