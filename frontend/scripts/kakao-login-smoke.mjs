import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = new URL(process.env.SMOKE_BASE_URL);
assert.equal(base.protocol, 'http:');
assert.equal(base.hostname, '127.0.0.1');
const mode = process.argv[2] ?? 'candidate';
assert.ok(['baseline', 'candidate'].includes(mode));
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });

async function fixture(enabled) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, serviceWorkers: 'block' });
  let request;
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/auth/me')) return route.fulfill({ status: 401 });
    if (url.pathname.endsWith('/auth/options')) {
      return route.fulfill({ json: { registrationEnabled: false, kakaoEnabled: enabled } });
    }
    if (url.pathname.endsWith('/auth/csrf')) {
      return route.fulfill({ json: { headerName: 'X-Fixture-Csrf', token: 'synthetic' } });
    }
    if (url.pathname.endsWith('/auth/kakao/start')) {
      assert.equal(route.request().method(), 'POST');
      assert.equal(route.request().headers()['x-fixture-csrf'], 'synthetic');
      request = route.request().postDataJSON();
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404 });
  });
  await page.route('**/oauth2/authorization/kakao', route => route.fulfill({
    contentType: 'text/html', body: '<h1>Provider boundary</h1>',
  }));
  return { page, request: () => request };
}

try {
  const regular = await fixture(true);
  await regular.page.goto(base.href);
  await regular.page.getByRole('heading', { name: '로그인', exact: true }).waitFor();
  const kakao = regular.page.getByRole('button', { name: '카카오 로그인', exact: true });
  if (mode === 'baseline') {
    assert.equal(await kakao.count(), 0);
    assert.equal(await regular.page.locator('input[name="email"],input[name="password"]').count(), 2);
    console.log(JSON.stringify({ mode, viewport: 390, kakaoEntry: 0, existingSnapFlowInputs: 2 }));
  } else {
    await kakao.waitFor();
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
    assert.equal(await unconfigured.page.getByRole('button', { name: '카카오 로그인', exact: true }).count(), 0);
    console.log(JSON.stringify({ mode, viewport: 390, kakaoEntry: 1, existingSnapFlowInputs: 0,
      rememberedFlag: true, inviteNotInAuthorizationUrl: true, hiddenWhenNotConfigured: true }));
  }
} finally {
  await browser.close();
}
