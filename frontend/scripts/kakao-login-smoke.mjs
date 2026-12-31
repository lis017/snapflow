import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = new URL(process.env.SMOKE_BASE_URL);
assert.equal(base.protocol, 'http:');
assert.equal(base.hostname, '127.0.0.1');
const mode = process.argv[2] ?? 'candidate';
assert.ok(['baseline', 'candidate', 'options-baseline', 'options-recovery', 'public-signup'].includes(mode));
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });

async function fixture(enabled, firstOptionsFailure = null, optionsReady = Promise.resolve()) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, serviceWorkers: 'block' });
  let request;
  let optionsRequests = 0;
  let authStarts = 0;
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/auth/me')) return route.fulfill({ status: 401 });
    if (url.pathname.endsWith('/auth/options')) {
      optionsRequests++;
      await optionsReady;
      if (optionsRequests === 1 && firstOptionsFailure === 'http') return route.fulfill({ status: 503 });
      if (optionsRequests === 1 && firstOptionsFailure === 'network') return route.abort('failed');
      if (optionsRequests === 1 && firstOptionsFailure === 'empty') return route.fulfill({ status: 204 });
      return route.fulfill({ json: { registrationEnabled: false, kakaoEnabled: enabled } });
    }
    if (url.pathname.endsWith('/auth/csrf')) {
      return route.fulfill({ json: { headerName: 'X-Fixture-Csrf', token: 'synthetic' } });
    }
    if (url.pathname.endsWith('/auth/kakao/start')) {
      assert.equal(route.request().method(), 'POST');
      assert.equal(route.request().headers()['x-fixture-csrf'], 'synthetic');
      authStarts++;
      request = route.request().postDataJSON();
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404 });
  });
  await page.route('**/oauth2/authorization/kakao', route => route.fulfill({
    contentType: 'text/html', body: '<h1>Provider boundary</h1>',
  }));
  return { page, request: () => request, optionsRequests: () => optionsRequests, authStarts: () => authStarts };
}

async function verifyExistingEntry() {
  let releaseOptions;
  const optionsReady = new Promise(resolve => { releaseOptions = resolve; });
  const regular = await fixture(true, null, optionsReady);
  await regular.page.goto(base.href);
  await regular.page.getByRole('heading', { name: '로그인', exact: true }).waitFor();
  const kakao = regular.page.getByRole('button', { name: '카카오 로그인', exact: true });
  if (mode !== 'baseline') {
    await regular.page.getByRole('status').getByText('카카오 로그인 설정 확인 중…').waitFor();
    await regular.page.getByRole('button', { name: '로그인', exact: true }).waitFor();
    assert.equal(await kakao.count(), 0);
    assert.equal(regular.authStarts(), 0);
  }
  releaseOptions();
  if (mode === 'baseline') {
    assert.equal(await kakao.count(), 0);
    assert.equal(await regular.page.locator('input[name="email"],input[name="password"]').count(), 2);
    console.log(JSON.stringify({ mode, viewport: 390, kakaoEntry: 0, existingSnapFlowInputs: 2 }));
  } else {
    await kakao.waitFor();
    const email = regular.page.getByRole('textbox', { name: '이메일' });
    const buttonBox = await kakao.boundingBox();
    const emailBox = await email.boundingBox();
    assert.ok(buttonBox && emailBox && buttonBox.y + buttonBox.height <= emailBox.y);
    assert.ok(await kakao.locator('img').evaluate(image => image.complete && image.naturalWidth > 0));
    await regular.page.getByRole('checkbox', { name: '이 기기에서 30일 로그인 유지' }).check();
    await kakao.click();
    await regular.page.getByRole('heading', { name: 'Provider boundary' }).waitFor();
    assert.deepEqual(regular.request(), { remember: true, linkCode: null });

    const invite = 'L'.repeat(43);
    const link = await fixture(true);
    await link.page.goto(base.href + '#kakao-link=' + invite);
    await link.page.getByRole('heading', { name: '카카오 계정 연결' }).waitFor();
    assert.equal(await link.page.locator('input[name="email"],input[name="password"]').count(), 0);
    await link.page.getByRole('button', { name: '카카오 로그인', exact: true }).click();
    await link.page.getByRole('heading', { name: 'Provider boundary' }).waitFor();
    assert.deepEqual(link.request(), { remember: false, linkCode: invite });
    assert.equal(new URL(link.page.url()).hash, '');

    const unconfigured = await fixture(false);
    await unconfigured.page.goto(base.href + '#kakao-link=' + invite);
    await unconfigured.page.getByRole('alert').waitFor();
    assert.equal(await unconfigured.page.getByRole('button', { name: '로그인 설정 다시 시도' }).count(), 0);
    assert.equal(await unconfigured.page.getByRole('button', { name: '카카오 로그인', exact: true }).count(), 0);
    await unconfigured.page.getByRole('button', { name: '일반 로그인으로 돌아가기', exact: true }).click();
    await unconfigured.page.getByRole('heading', { name: '로그인', exact: true }).waitFor();
    assert.equal(await unconfigured.page.locator('input[name="email"],input[name="password"]').count(), 2);
    await unconfigured.page.getByRole('status').getByText('현재 카카오 로그인을 사용할 수 없어요.').waitFor();
    assert.equal(await unconfigured.page.getByRole('button', { name: '로그인', exact: true }).isEnabled(), true);
    assert.equal(unconfigured.optionsRequests(), 1);
    assert.equal(unconfigured.authStarts(), 0);
    console.log(JSON.stringify({ mode, viewport: 390, kakaoEntry: 1, existingSnapFlowInputs: 0,
      rememberedFlag: true, inviteNotInAuthorizationUrl: true, hiddenWhenNotConfigured: true }));
  }
}

async function verifyOptionsRecovery() {
  const invite = 'L'.repeat(43);
  const scenarios = [
    { path: '', failure: 'http' },
    { path: '#kakao-link=' + invite, failure: 'network' },
    { path: '#kakao-link=' + invite, failure: 'empty' },
  ];
  for (const { path, failure } of scenarios) {
    const entry = await fixture(true, failure);
    const { page } = entry;
    const firstFailure = page.waitForEvent(failure === 'network' ? 'requestfailed' : 'response', {
      predicate: event => event.url().endsWith('/api/auth/options'),
    });
    await page.goto(base.href + path);
    await firstFailure;
    await page.getByRole('heading', { name: path ? '카카오 계정 연결' : '로그인', exact: true }).waitFor();
    const kakao = page.getByRole('button', { name: '카카오 로그인', exact: true });
    const retry = page.getByRole('button', { name: '로그인 설정 다시 시도', exact: true });

    if (mode === 'options-baseline') {
      if (path) await page.getByRole('alert').getByText('현재 카카오 로그인 연결을 사용할 수 없어요.').waitFor();
      assert.equal(await retry.count(), 0);
      assert.equal(await kakao.count(), 0);
      assert.equal(entry.optionsRequests(), 1);
      assert.equal(entry.authStarts(), 0);
      continue;
    }

    await page.getByRole('alert').getByText('로그인 설정을 불러오지 못했어요.').waitFor();
    assert.equal(await kakao.count(), 0);
    assert.equal(entry.authStarts(), 0);
    if (!path) {
      await page.getByRole('textbox', { name: '이메일' }).fill('synthetic-pilot@example.test');
      await page.locator('input[name="password"]').fill('synthetic-draft-password');
      await page.getByRole('checkbox', { name: '이 기기에서 30일 로그인 유지' }).check();
    }
    await retry.click();
    await kakao.waitFor();
    assert.equal(new URL(page.url()).hash, path);
    assert.equal(entry.optionsRequests(), 2);
    assert.equal(entry.authStarts(), 0);
    assert.equal(await retry.count(), 0);
    if (!path) {
      assert.equal(await page.getByRole('textbox', { name: '이메일' }).inputValue(), 'synthetic-pilot@example.test');
      assert.equal(await page.locator('input[name="password"]').inputValue(), 'synthetic-draft-password');
      assert.equal(await page.getByRole('checkbox', { name: '이 기기에서 30일 로그인 유지' }).isChecked(), true);
    }
    await kakao.click();
    await page.getByRole('heading', { name: 'Provider boundary' }).waitFor();
    assert.equal(entry.authStarts(), 1);
    assert.deepEqual(entry.request(), { remember: !path, linkCode: path ? invite : null });
    assert.equal(new URL(page.url()).hash, '');
  }
  console.log(JSON.stringify({ mode, viewport: 390, testedFailures: scenarios.length,
    recoveredWithoutReload: mode === 'options-recovery' ? scenarios.length : 0 }));
}

async function verifyPublicSignup() {
  const nonce = '12345678-1234-1234-1234-123456789abc';
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, serviceWorkers: 'block' });
  let signupRequests = 0;
  let signedIn = false;
  await page.route('**/api/**', async route => {
    const { pathname } = new URL(route.request().url());
    switch (pathname) {
      case '/api/auth/options': return route.fulfill({ json: { registrationEnabled: false, kakaoEnabled: true } });
      case '/api/auth/csrf': return route.fulfill({ json: { headerName: 'X-Fixture-Csrf', token: 'synthetic' } });
      case '/api/auth/me': return signedIn ? route.fulfill({ json: { email: 'newcomer@example.test' } }) : route.fulfill({ status: 401 });
      case '/api/auth/kakao/start': return route.fulfill({ status: 204 });
      case '/api/auth/kakao/signup': {
        assert.equal(route.request().headers()['x-fixture-csrf'], 'synthetic');
        const body = route.request().postDataJSON();
        assert.equal(body.nonce, nonce);
        signupRequests++;
        if (signupRequests === 1) return route.fulfill({ status: 409 });
        assert.equal(body.email, 'newcomer@example.test');
        return route.fulfill({ status: 201, json: { remember: true } });
      }
      case '/api/auth/login':
        assert.equal(signupRequests, 2);
        assert.equal(new URLSearchParams(route.request().postData()).get('remember-device'), 'true');
        signedIn = true;
        return route.fulfill({ status: 204 });
      default: return route.fulfill({ json: [] });
    }
  });
  await page.route('**/oauth2/authorization/kakao', route => route.fulfill({
    status: 302, headers: { location: base.href + '#kakao-signup=' + nonce },
  }));
  await page.goto(base.href);
  await page.getByRole('button', { name: '카카오 로그인', exact: true }).click();
  await page.getByRole('heading', { name: '카카오 첫 계정 설정' }).waitFor();
  await page.getByRole('textbox', { name: '이메일' }).fill('existing@example.test');
  await page.locator('input[name=password]').fill('synthetic-new-password');
  await page.locator('input[name=confirm-password]').fill('synthetic-new-password');
  await page.getByRole('button', { name: '가입하고 시작하기' }).click();
  await page.getByRole('alert').getByText(/이미 사용 중인 이메일/).waitFor();
  await page.getByRole('textbox', { name: '이메일' }).fill('newcomer@example.test');
  const sessionRequest = page.waitForResponse(response => response.url().endsWith('/api/auth/me') && response.status() === 200);
  await page.getByRole('button', { name: '가입하고 시작하기' }).click();
  await sessionRequest;
  await page.waitForFunction(() => location.hash === '');
  assert.equal(signupRequests, 2);
  console.log(JSON.stringify({ mode, viewport: 390, conflictRecovered: true, sessionOpened: true }));
}

try {
  if (mode === 'public-signup') await verifyPublicSignup();
  else if (mode.startsWith('options-')) await verifyOptionsRecovery();
  else await verifyExistingEntry();
} finally {
  await browser.close();
}
