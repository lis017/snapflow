import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, request } from 'playwright-core';
import { verifyRegistration } from './registration-acceptance.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/statistics.json', import.meta.url), 'utf8'));
if (process.argv.includes('--inputs')) {
  console.log(JSON.stringify(fixture, null, 2));
  process.exit(0);
}

const { BROWSER_EXECUTABLE, DB_URL, JAVA_HOME } = process.env;
if (!BROWSER_EXECUTABLE || !DB_URL?.startsWith('jdbc:mysql://127.0.0.1:')) {
  throw new Error('Set BROWSER_EXECUTABLE and DB_URL for an isolated loopback MySQL database.');
}
if (process.platform === 'win32' && !JAVA_HOME) {
  throw new Error('Set JAVA_HOME to the JDK 21 directory so test-server shutdown targets the real JVM.');
}

const backend = fileURLToPath(new URL('../../backend/', import.meta.url));
const java = JAVA_HOME
  ? join(JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  : 'java';
const app = spawn(java, [
  '-jar', 'target/backend-0.1.0-SNAPSHOT.jar',
  '--server.address=127.0.0.1',
  '--server.port=0',
  '--spring.web.resources.static-locations=file:../frontend/dist/',
  '--app.reminders.scheduler-enabled=false',
], { cwd: backend, windowsHide: true });

function appPort() {
  return new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => fail(new Error('App startup timed out')), 20000);
    function fail(error) {
      clearTimeout(timeout);
      reject(error);
    }
    app.once('error', fail);
    app.once('exit', (code) => fail(new Error(`App exited with code ${code}\n${output.slice(-1400)}`)));
    app.stdout.on('data', (chunk) => {
      output = (output + chunk).slice(-6000);
      const result = /Tomcat started on port (\d+)/.exec(output);
      if (result) {
        clearTimeout(timeout);
        resolve(result[1]);
      }
    });
    app.stderr.resume();
  });
}

async function mutate(client, path, data, expected, form = false) {
  const csrf = await client.get('/api/auth/csrf');
  assert.equal(csrf.status(), 200);
  const { headerName, token } = await csrf.json();
  const response = await client.post(path, {
    headers: { [headerName]: token },
    ...(form ? { form: data } : { data }),
  });
  assert.equal(response.status(), expected, path);
}

async function account(client) {
  const credentials = { email: `stats-${randomUUID()}@example.test`, password: randomUUID() };
  await mutate(client, '/api/auth/register', credentials, 201);
  await mutate(client, '/api/auth/login', credentials, 204, true);
  return credentials;
}

async function verifyAccountAndPwa(page, credentials) {
  await page.getByRole('button', { name: '내 체험단', exact: true }).click();
  const firstCampaign = fixture.owner[0].name;
  await page.getByRole('button', { name: firstCampaign + ' 삭제', exact: true }).click();
  await page.getByRole('button', { name: firstCampaign + ' 삭제 확인', exact: true }).click();
  await page.getByRole('status').getByText('삭제했습니다.').waitFor();
  assert.equal((await (await page.request.get('/api/campaigns')).json()).length, 1);

  await page.getByRole('button', { name: '계정 관리', exact: true }).click();
  const nextPassword = randomUUID();
  await page.getByLabel('현재 비밀번호', { exact: true }).fill(credentials.password);
  await page.getByLabel('새 비밀번호', { exact: true }).fill(nextPassword);
  await page.getByLabel('새 비밀번호 확인', { exact: true }).fill(nextPassword);
  await page.getByRole('button', { name: '비밀번호 변경', exact: true }).click();
  await page.getByRole('heading', { name: '로그인', exact: true }).waitFor();
  await page.getByLabel('이메일', { exact: true }).fill(credentials.email);
  await page.getByLabel('비밀번호', { exact: true }).fill(nextPassword);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await page.getByRole('button', { name: '계정 관리', exact: true }).click();
  await page.getByRole('button', { name: '계정 삭제 진행', exact: true }).click();
  await page.getByLabel('삭제 확인 비밀번호', { exact: true }).fill(nextPassword);
  await page.getByRole('button', { name: '계정 영구 삭제', exact: true }).click();
  await page.getByRole('heading', { name: '로그인', exact: true }).waitFor();
  assert.equal((await page.request.get('/api/auth/me')).status(), 401);

  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const cdp = await page.context().newCDPSession(page);
  const appManifest = await cdp.send('Page.getAppManifest');
  assert.deepEqual(appManifest.errors, []);
  const manifest = JSON.parse(appManifest.data);
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  const cachePaths = await page.evaluate(async () => {
    const keys = await caches.keys();
    const lists = await Promise.all(keys.map(async (key) => (await caches.open(key)).keys()));
    return lists.flat().map((entry) => new URL(entry.url).pathname).sort();
  });
  assert.deepEqual(cachePaths, ['/icons/calendar-192.png', '/icons/calendar-512.png', '/offline.html']);
  await page.context().setOffline(true);
  try {
    await page.reload();
    await page.getByRole('heading', { name: '연결이 끊겼습니다' }).waitFor();
  } finally {
    await page.context().setOffline(false);
  }
  console.log('MVP mobile acceptance: campaign deletion, password rotation, account deletion, manifest, offline fallback, private-data cache exclusion');
}

let browser;
let other;
try {
  const baseURL = 'http://127.0.0.1:' + await appPort();
  browser = await chromium.launch({ executablePath: BROWSER_EXECUTABLE });
  const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Seoul' });
  page.setDefaultTimeout(7000);
  const credentials = await account(page.request);
  for (const campaign of fixture.owner) {
    await mutate(page.request, '/api/campaigns', campaign, 201);
  }
  other = await request.newContext({ baseURL });
  await account(other);
  await mutate(other, '/api/campaigns', fixture.other, 201);

  const selectedMonth = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' })
    .format(new Date());
  const stats = await page.request.get('/api/campaigns/statistics?month=' + selectedMonth);
  assert.equal(stats.status(), 200);
  assert.deepEqual(await stats.json(), {
    month: selectedMonth,
    ...fixture.expected,
  });

  await page.goto('/');
  await page.getByRole('button', { name: '기본 통계', exact: true }).click();
  const metric = page.getByTestId('monthly-registered');
  await metric.getByText(String(fixture.expected.monthlyRegistered), { exact: true }).waitFor();
  const status = page.getByRole('list', { name: '현재 상태별 건수' });
  assert.deepEqual(await status.getByRole('listitem').allTextContents(), fixture.statusRows);
  const previousMonth = new Date(selectedMonth + '-01T00:00:00Z');
  previousMonth.setUTCMonth(previousMonth.getUTCMonth() - 1);
  await page.getByLabel('등록월').fill(previousMonth.toISOString().slice(0, 7));
  await metric.getByText('0', { exact: true }).waitFor();
  assert.deepEqual(await status.getByRole('listitem').allTextContents(), fixture.statusRows);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  console.log(`Stats acceptance: ${fixture.cases.length}/${fixture.cases.length} (${fixture.cases.join(', ')})`);
  if (process.argv.includes('--mvp')) await verifyAccountAndPwa(page, credentials);
  if (process.argv.includes('--registration')) await verifyRegistration(page, selectedMonth);
  if (process.argv.includes('--pilot-local-ai')) {
    await page.getByRole('button', { name: '내 체험단', exact: true }).click();
    await page.getByRole('button', { name: 'AI로 등록', exact: true }).click();
    await page.getByRole('button', { name: '기기에서 분석', exact: true }).click();
    const requests = [];
    page.on('request', request => requests.push(request));
    await page.context().setOffline(true);
    await page.getByLabel('문자 내용').fill('방문일: 2028-02-29');
    await page.getByRole('button', { name: '기기에서 초안 만들기', exact: true }).click();
    await page.getByRole('heading', { name: 'AI 초안 확인' }).waitFor();
    assert.equal(await page.getByLabel('방문일', { exact: true }).inputValue(), '2028-02-29');
    assert.equal(requests.length, 0);
    await page.context().setOffline(false);
    const name = '파일럿 기기 분석 합성 일정';
    await page.getByLabel('체험단 이름').fill(name);
    await page.getByLabel('상태', { exact: true }).selectOption('SELECTED');
    const response = page.waitForResponse(reply => new URL(reply.url()).pathname === '/api/campaigns'
      && reply.request().method() === 'POST');
    await page.getByRole('button', { name: '저장', exact: true }).click();
    const saved = await response;
    assert.equal(saved.status(), 201);
    assert.equal((await saved.json()).visitDate, '2028-02-29');
    await page.getByRole('heading', { name, exact: true }).waitFor();
    await page.reload();
    const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
    await card.getByText('2028-02-29', { exact: true }).waitFor();
    await card.getByRole('button', { name: '블로그 초안 만들기', exact: true }).click();
    await card.getByLabel('이번 체험 메모').fill('합성 메모');
    await card.getByRole('button', { name: '내 AI 요청문 복사', exact: true }).click();
    const prompt = await card.getByLabel('내 AI에 붙여넣을 요청문').inputValue();
    assert.ok(prompt.includes(name) && prompt.includes('합성 메모'));
    await card.getByRole('button', { name: name + ' 삭제', exact: true }).click();
    await card.getByRole('button', { name: '취소', exact: true }).click();
    assert.equal(await card.getByLabel('내 AI에 붙여넣을 요청문').inputValue(), prompt);
    assert.equal(await card.getByRole('link', { name: 'ChatGPT 열기' }).getAttribute('href'), 'https://chatgpt.com/');
    assert.equal(requests.some(request => /\/api\/campaigns\/.*blog-draft/.test(request.url())), false);
    console.log('PILOT_LOCAL_AI offline date draft, confirmed MySQL save/reload, personal prompt without generation request');
}
} finally {
  await other?.dispose();
  await browser?.close();
  if (app.exitCode === null && app.signalCode === null && app.pid) {
    const exited = once(app, 'exit');
    app.kill();
    const timeout = setTimeout(() => app.kill('SIGKILL'), 2000);
    try {
      await exited;
    } finally {
      clearTimeout(timeout);
    }
  }
}
