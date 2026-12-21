import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const [mode, image] = process.argv.slice(2);
assert.ok(['baseline', 'candidate'].includes(mode) && image, 'Usage: node frontend/scripts/pilot-onboarding-acceptance.mjs baseline|candidate APP_IMAGE');
const name = 'snapflow-pilot-test-' + randomUUID().slice(0, 8);
const db = name + '-db';
const app = name + '-app';
const oldEmail = 'fixture-pilot@example.test';
const newEmail = 'fixture-owner@example.test';
const oldPassword = 'synthetic-old-password';
const newPassword = 'synthetic-new-password';
const code = 'F'.repeat(43);
const cookie = 'snapflow-remember';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000 }).trim();
const contexts = [];
let browser;
let networkCreated = false;

async function waitUntil(check) {
  for (let n = 0; n < 60; n++) {
    try { if (await check()) return; } catch {}
    await delay(1000);
  }
  throw new Error('Local container did not become ready');
}

async function jsonWrite(request, base, path, data) {
  const token = await (await request.get(base + '/api/auth/csrf')).json();
  return request.post(base + '/api' + path, { headers: { [token.headerName]: token.token }, data });
}

async function mobile(base, cookies = []) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'ko-KR', serviceWorkers: 'block',
  });
  contexts.push(context);
  if (cookies.length) await context.addCookies(cookies);
  const page = await context.newPage();
  await page.goto(base);
  return { context, page };
}

async function checkDashboard(page) {
  await page.getByRole('heading', { name: '내 체험단', exact: true }).waitFor();
}

try {
  docker('network', 'create', name);
  networkCreated = true;
  docker('run', '--rm', '-d', '--name', db, '--network', name, '-e', 'MYSQL_ROOT_PASSWORD=synthetic-root',
    '-e', 'MYSQL_DATABASE=scheduler', '-e', 'MYSQL_USER=fixture', '-e', 'MYSQL_PASSWORD=synthetic-db', 'mysql:8.4.13');
  await waitUntil(() => docker('exec', db, 'mysqladmin', 'ping', '-h', '127.0.0.1', '-ufixture', '-psynthetic-db').includes('alive'));
  docker('run', '--rm', '-d', '--name', app, '--network', name, '-p', '127.0.0.1::8080',
    '-e', 'DB_URL=jdbc:mysql://' + db + ':3306/scheduler', '-e', 'DB_USERNAME=fixture', '-e', 'DB_PASSWORD=synthetic-db',
    '-e', 'SESSION_COOKIE_SECURE=false', '-e', 'REMINDER_SCHEDULER_ENABLED=false',
    '-e', 'PILOT_CLAIM_ACCOUNT_ID=1', '-e', 'PILOT_CLAIM_EXPIRES_AT=2099-01-01T00:00:00Z',
    '-e', 'PILOT_CLAIM_SHA256=' + createHash('sha256').update(code).digest('hex'), image);
  const base = 'http://127.0.0.1:' + docker('port', app, '8080/tcp').split(':').at(-1);
  await waitUntil(async () => (await fetch(base, { signal: AbortSignal.timeout(2000) })).ok);
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true });

  const first = await mobile(base);
  assert.equal((await jsonWrite(first.context.request, base, '/auth/register', { email: oldEmail, password: oldPassword })).status(), 201);
  await first.page.getByLabel('이메일', { exact: true }).fill(oldEmail);
  await first.page.getByLabel('비밀번호', { exact: true }).fill(oldPassword);
  await first.page.getByRole('button', {name:'로그인', exact:true}).click();
  await checkDashboard(first.page);
  const created = await jsonWrite(first.context.request, base, '/campaigns', { name:'합성 파일럿 일정', status:'SELECTED', visitDate:'2026-12-31' });
  assert.equal(created.status(), 201);
  const { id } = await created.json();
  const oldCookies = await first.context.cookies();
  const eligible = oldCookies.filter(value => value.expires > 0);
  await first.context.close();

  if (mode === 'baseline') {
    assert.equal(eligible.length, 0);
    const before = await mobile(base, eligible);
    await before.page.getByRole('heading', {name:'로그인', exact:true}).waitFor();
    assert.equal((await before.context.request.get(base + '/api/auth/me')).status(), 401);
    console.log(JSON.stringify({ mode, viewport:390, presetCredentialInputs:2, reopeningCredentialInputs:2, reopeningStatus:401, persistentCookie:false }));
  } else {
    const setup = await mobile(base + '/#claim=' + code);
    await setup.page.getByRole('heading', {name:'내 계정 설정', exact:true}).waitFor();
    await setup.page.getByLabel('이메일', {exact:true}).fill(newEmail);
    await setup.page.getByLabel('비밀번호', {exact:true}).fill(newPassword);
    await setup.page.getByLabel('비밀번호 확인', {exact:true}).fill(newPassword);
    await setup.page.getByRole('checkbox', {name:'이 기기에서 30일 로그인 유지'}).check();
    await setup.page.getByRole('button', {name:'내 계정으로 시작하기'}).click();
    await checkDashboard(setup.page);
    assert.equal(new URL(setup.page.url()).hash, '');
    assert.equal((await (await setup.context.request.get(base + '/api/auth/me')).json()).email, newEmail);
    const saved = (await setup.context.cookies()).filter(value => value.expires > 0);
    assert.deepEqual(saved.map(value => value.name), [cookie]);
    await setup.context.close();

    const reopened = await mobile(base, saved);
    await checkDashboard(reopened.page);
    await reopened.page.getByRole('button', {name:'월간 일정', exact:true}).click();
    const schedule = await reopened.context.request.get(base + '/api/campaigns/schedule?month=2026-12');
    assert.equal(schedule.status(), 200);
    assert.deepEqual((await schedule.json()).map(row => row.campaignId), [id]);
    await reopened.page.getByRole('button', {name:'로그아웃', exact:true}).click();
    await reopened.page.getByRole('heading', {name:'로그인', exact:true}).waitFor();
    const revoked = await mobile(base, saved);
    await revoked.page.getByRole('heading', {name:'로그인', exact:true}).waitFor();
    assert.equal((await revoked.context.request.get(base + '/api/auth/me')).status(), 401);
    const reuse = await jsonWrite(revoked.context.request, base, '/auth/claim',
      { code, email:'fixture-reuse@example.test', password:newPassword });
    assert.equal(reuse.status(), 404);
    console.log(JSON.stringify({ mode, viewport:390, presetCredentialInputs:0, reopeningCredentialInputs:0, reopeningStatus:200,
      persistentCookie:true, scheduleCount:1, sameCampaignId:true, publicUserFeedbackVerified:false, afterLogout:401, reusedLinkStatus:404 }));
  }
} finally {
  for (const context of contexts) await context.close().catch(() => {});
  if (browser) await browser.close();
  for (const container of [app, db]) {
    try { docker('stop', container); } catch {}
  }
  if (networkCreated) docker('network', 'rm', name);
}
