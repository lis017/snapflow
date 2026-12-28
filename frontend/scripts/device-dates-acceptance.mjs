import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const fixture = JSON.parse(await readFile(new URL('./fixtures/device-dates-holdout.json', import.meta.url), 'utf8'));
const source = fixture[0][1];
const baseline = process.argv.includes('--baseline');
const server = spawn(process.execPath, [fileURLToPath(new URL('./browser-workspace.mjs', import.meta.url)), 'serve'], {
  stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
});
const serverExited = once(server, 'exit');
const output = createInterface({ input: server.stdout });
let browser;
try {
  let baseURL;
  for await (const line of output) {
    if (line.startsWith('BROWSER_WORKSPACE_URL ')) {
      baseURL = line.split(' ')[1];
      break;
    }
    if (line.startsWith('BROWSER_WORKSPACE_ARTIFACTS ')) console.log(line);
  }
  assert.ok(baseURL, 'Isolated browser workspace did not start');
  server.stdout.resume();
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
  const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const extraction = page.getByRole('button', { name: /^(AI로 등록|스크린샷으로 등록)$/ });
  const device = page.getByRole('button', { name: '기기에서 분석', exact: true });
  const submitLocal = page.getByRole('button', { name: '기기에서 초안 만들기', exact: true });
  const draft = page.getByRole('heading', { name: 'AI 초안 확인', exact: true });
  const cancel = page.getByRole('button', { name: '취소', exact: true });
  const submitSave = page.getByRole('button', { name: '저장', exact: true });
  const input = (name) => page.getByLabel(name, { exact: true });
  const requests = [];
  page.on('request', (request) => requests.push(request));

  async function savedCampaigns() {
    const response = await page.request.get('/api/campaigns');
    assert.equal(response.status(), 200);
    return response.json();
  }

  await page.route('**/api/campaigns/extract/availability', (route) => route.fulfill({
    json: { state: baseline ? 'ready' : 'disabled' },
  }));
  await page.route('**/api/campaigns/extract', async (route) => {
    assert.equal(baseline, true, 'Device acceptance made a cloud extraction request');
    const data = await new Response(route.request().postDataBuffer(), {
      headers: { 'Content-Type': route.request().headers()['content-type'] },
    }).formData();
    assert.equal(data.get('text').replaceAll('\r\n', '\n'), source);
    await route.fulfill({ status: 422 });
  });

  await page.goto('/');
  await page.getByRole('button', { name: '새 계정 만들기' }).click();
  await input('이메일').fill('device-' + randomUUID() + '@example.test');
  await input('비밀번호').fill(randomUUID());
  await page.getByRole('button', { name: '가입하고 시작하기' }).click();
  await extraction.click();
  if (baseline) {
    await page.getByRole('button', { name: '텍스트', exact: true }).click();
    const formRequests = requests.slice();
    await input('문자 내용').fill(source);
    await page.getByRole('button', { name: '분석하고 검토하기' }).click();
    await page.getByRole('alert').filter({ hasText: '초안을 만들 수 없습니다' }).waitFor();
    assert.equal(await device.count(), 0);
    assert.deepEqual(await savedCampaigns(), []);
    const campaignRequests = (records) => records.map((request) =>
      request.method() + ' ' + new URL(request.url()).pathname);
    assert.deepEqual(campaignRequests(formRequests.filter((request) =>
      new URL(request.url()).pathname === '/api/campaigns/extract/availability')),
    ['GET /api/campaigns/extract/availability']);
    assert.deepEqual(campaignRequests(requests.slice(formRequests.length)),
      ['GET /api/auth/csrf', 'POST /api/campaigns/extract']);
    console.log('BASELINE_DEVICE localEntrypoints=0 availabilityGets=1 csrfGets=1 cloudPosts=1 sourceSent=1 saved=0');
  } else {
    await page.getByRole('alert').filter({ hasText: '비활성화' }).waitFor();
    const beforeOffline = requests.length;
    await page.context().setOffline(true);
    await device.click();
    await input('문자 내용').fill(source);
    const clickCallbackMs = await submitLocal.evaluate((button) => {
      const started = performance.now();
      button.click();
      return performance.now() - started;
    });
    await draft.waitFor();
    assert.equal(await input('체험단 이름').inputValue(), '');
    assert.equal(await input('상태').inputValue(), '');
    for (const [name, expected] of [
      ['방문일', '2028-02-29'], ['리뷰 마감일', '2028-03-08'], ['재지원 가능일', '2028-04-01'],
    ]) assert.equal(await input(name).inputValue(), expected);
    assert.equal(requests.length, beforeOffline, 'Inference and review attempted a network request');
    await page.context().setOffline(false);
    assert.deepEqual(await savedCampaigns(), []);
    const name = '기기 분석 검증 체험단';
    await input('체험단 이름').fill(name);
    await submitSave.click();
    assert.equal(requests.length, beforeOffline, 'An unconfirmed status reached the server');
    await input('상태').selectOption('SELECTED');
    const create = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/campaigns'
      && response.request().method() === 'POST');
    await submitSave.dblclick();
    const reply = await create;
    assert.equal(reply.status(), 201);
    const created = await reply.json();
    const sent = reply.request();
    assert.deepEqual(sent.postDataJSON(), {
      name, status: 'SELECTED', visitDate: '2028-02-29', reviewDueDate: '2028-03-08', reapplyDate: '2028-04-01',
    });
    assert.equal(await sent.headerValue('X-SnapFlow-Draft-Review'), null);
    await page.getByRole('heading', { name, exact: true }).waitFor();
    await page.reload();
    await page.getByRole('heading', { name, exact: true }).waitFor();
    const saved = await savedCampaigns();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].id, created.id);
    for (const [key, value] of Object.entries(sent.postDataJSON())) assert.equal(saved[0][key], value);
    assert.equal(requests.filter((request) => request.method() === 'POST'
      && new URL(request.url()).pathname === '/api/campaigns').length, 1);
    console.log('DEVICE_BROWSER offlineRequests=0 unconfirmedCreates=0 confirmedCreates=1 persistedAfterReload=1');
    console.log('DEVICE_BROWSER_TIMING ' + JSON.stringify({ samples: 1, clickCallbackMs }));

    await extraction.click();
    await device.click();
    await input('문자 내용').fill(fixture.find(([id]) => id === 'ambiguous')[1]);
    const beforeFailure = requests.length;
    await submitLocal.click();
    await page.getByRole('alert').filter({ hasText: '확실한 날짜를 찾지 못했습니다' }).waitFor();
    assert.equal(await draft.count(), 0);
    assert.equal(requests.length, beforeFailure);
    const overlong = '방문일: 2028-03-01\n' + ' '.repeat(6000) + '\n위 방문은 취소되었습니다.';
    await input('문자 내용').fill('');
    await input('문자 내용').focus();
    await page.keyboard.insertText(overlong);
    assert.equal(await input('문자 내용').inputValue(), overlong);
    await submitLocal.click();
    await page.getByRole('alert').filter({ hasText: '6,000자를 넘습니다' }).waitFor();
    assert.equal(await draft.count(), 0);
    assert.equal(requests.length, beforeFailure);

    await page.getByRole('button', { name: '직접 등록', exact: true }).click();
    await page.getByRole('heading', { name: '체험단 등록', exact: true }).waitFor();
    assert.equal(await input('방문일').inputValue(), '');
    await cancel.click();
    console.log('DEVICE_BROWSER ambiguousDrafts=0 overlongDrafts=0 fallbackRequests=0 manualReady=1');

    if (process.argv.includes('--cloud-regression')) {
      const smoke = spawn(process.execPath, [fileURLToPath(new URL('./extraction-smoke.mjs', import.meta.url))], {
        env: { ...process.env, SMOKE_BASE_URL: baseURL }, stdio: 'inherit', windowsHide: true,
      });
      assert.deepEqual(await once(smoke, 'exit'), [0, null], 'Cloud extraction regression failed');
    }
  }
} finally {
  await browser?.close();
  server.stdin.end();
  await serverExited;
}
