import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const { SMOKE_BASE_URL, BROWSER_EXECUTABLE } = process.env;
if (!SMOKE_BASE_URL || !BROWSER_EXECUTABLE) {
  throw new Error('Set SMOKE_BASE_URL and BROWSER_EXECUTABLE for an isolated local app.');
}
const base = new URL(SMOKE_BASE_URL);
if (base.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(base.hostname)) {
  throw new Error('Browser smoke creates synthetic data and only supports local HTTP.');
}

const fixture = (name) => new URL(`../../backend/src/test/resources/extraction/${name}`, import.meta.url);
const draft = JSON.parse(await readFile(fixture('draft-review.json'), 'utf8'));
const source = (await readFile(fixture('synthetic-message.txt'), 'utf8')).trimEnd();

const browser = await chromium.launch({ executablePath: BROWSER_EXECUTABLE });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(7000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  let submitted;
  await page.route('**/api/campaigns/extract', async (route) => {
    const request = route.request();
    submitted = {
      contentType: request.headers()['content-type'],
      base64: request.postDataBuffer().toString('base64'),
    };
    await route.fulfill({ json: draft });
  });

  await page.goto(base.href);
  await page.getByRole('button', { name: '새 계정 만들기' }).click();
  await page.getByLabel('이메일').fill(`smoke-${randomUUID()}@example.test`);
  await page.getByLabel('비밀번호', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '가입하고 시작하기' }).click();

  async function textDraft() {
    await page.getByRole('button', { name: 'AI로 등록' }).click();
    await page.getByLabel('문자 내용').fill(source);
    await page.getByLabel('메시지 작성일 (선택)').fill('2026-12-21');
    await page.getByRole('button', { name: '분석하고 검토하기' }).click();
    await page.getByRole('heading', { name: 'AI 초안 확인' }).waitFor();
  }

  async function savedCampaigns() {
    const response = await page.request.get(new URL('/api/campaigns', base).href);
    assert.equal(response.status(), 200);
    return response.json();
  }

  await textDraft();
  assert.deepEqual(await savedCampaigns(), []);
  assert.equal(await page.getByLabel('리뷰 마감일', { exact: true }).inputValue(), '2026-12-22');
  assert.equal(await page.getByLabel('재지원 가능일', { exact: true }).inputValue(), '');
  await page.getByLabel('리뷰 마감일', { exact: true }).fill('2026-12-23');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('저장했습니다.', { exact: true }).waitFor();
  assert.equal((await savedCampaigns())[0].reviewDueDate, '2026-12-23');

  await textDraft();
  const duplicates = page.getByRole('region', { name: '기존 등록 확인' });
  await duplicates.getByRole('button', { name: /가상 체험단 수정/ }).click();
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('저장했습니다.', { exact: true }).waitFor();
  assert.equal((await savedCampaigns()).length, 1);

  await page.getByRole('button', { name: 'AI로 등록' }).click();
  await page.getByRole('button', { name: '스크린샷', exact: true }).click();
  const blankPng = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 100;
    const context = canvas.getContext('2d');
    context.fillStyle = 'white';
    context.fillRect(0, 0, 100, 100);
    return canvas.toDataURL().split(',')[1];
  });
  await page.getByLabel('스크린샷', { exact: true }).setInputFiles({
    name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(blankPng, 'base64'),
  });
  const preview = page.locator('canvas[aria-label="전송할 스크린샷"]');
  await preview.waitFor();
  const bounds = await preview.boundingBox();
  await page.mouse.move(bounds.x + 20, bounds.y + 20);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 80, bounds.y + 80);
  await page.mouse.up();
  await page.getByRole('button', { name: '분석하고 검토하기' }).click();
  await page.getByRole('heading', { name: 'AI 초안 확인' }).waitFor();
  const pixels = await page.evaluate(async ({ contentType, base64 }) => {
    const bytes = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
    const form = await new Response(bytes, { headers: { 'Content-Type': contentType } }).formData();
    const bitmap = await createImageBitmap(form.get('image'));
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 100;
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    return [Array.from(context.getImageData(50, 50, 1, 1).data),
      Array.from(context.getImageData(10, 10, 1, 1).data)];
  }, submitted);
  assert.deepEqual(pixels, [[0, 0, 0, 255], [255, 255, 255, 255]]);
  const initialSubmission = submitted;
  const input = page.getByLabel('체험단 이름', { exact: true });
  await input.fill('편집 중인 이름');
  let reanalysisCalls = 0;
  const reanalyzedName = '사진 재분석 결과';
  await page.route('**/api/campaigns/extract', async route => {
    const request = route.request();
    const form = await new Response(request.postDataBuffer(), {
      headers: { 'Content-Type': request.headers()['content-type'] },
    }).formData();
    const initial = await new Response(Buffer.from(initialSubmission.base64, 'base64'), {
      headers: { 'Content-Type': initialSubmission.contentType },
    }).formData();
    assert.equal(initial.has('reanalyze'), false);
    assert.equal(form.get('reanalyze'), 'true');
    assert.deepEqual(Buffer.from(await form.get('image').arrayBuffer()), Buffer.from(await initial.get('image').arrayBuffer()));
    reanalysisCalls++;
    if (reanalysisCalls === 1) await route.fulfill({ status: 502 });
    else await route.fulfill({ json: { ...draft, name: { value: reanalyzedName, evidence: reanalyzedName } } });
  }, { times: 2 });
  const reanalyze = page.getByRole('button', { name: '사진 재분석', exact: true });
  await reanalyze.click();
  await page.getByRole('alert').filter({ hasText: '사진을 재분석하지 못했습니다' }).waitFor();
  assert.equal(await input.inputValue(), '편집 중인 이름');
  await reanalyze.click();
  await page.waitForFunction(name => document.querySelector('#campaign-name')?.value === name, reanalyzedName);
  assert.equal(await reanalyze.count(), 0);
  assert.equal(reanalysisCalls, 2);
  console.log('Pilot photo reanalysis passed: same masked image, failed edit preserved, explicit success');

  await page.getByRole('button', { name: '취소', exact: true }).click();

  await page.unroute('**/api/campaigns/extract');
  await page.getByRole('button', { name: 'AI로 등록' }).click();
  await page.getByLabel('문자 내용').fill(source);
  await page.getByRole('button', { name: '분석하고 검토하기' }).click();
  await page.getByRole('alert').filter({ hasText: '비활성화' }).waitFor();
  await page.getByRole('button', { name: '직접 등록', exact: true }).click();
  await page.getByRole('heading', { name: '체험단 등록' }).waitFor();
  assert.equal((await savedCampaigns()).length, 1);

  await page.getByRole('button', { name: '취소', exact: true }).click();
  const deviceCases = JSON.parse(await readFile(new URL('./fixtures/device-dates-holdout.json', import.meta.url), 'utf8'));
  const [deviceSource, expectedDates] = deviceCases[0].slice(1);
  const requests = [];
  page.on('request', request => requests.push(request));
  const openDevice = async () => {
    await page.getByRole('button', { name: 'AI로 등록' }).click();
    await page.getByRole('button', { name: '기기에서 분석', exact: true }).click();
  };
  const localSubmit = page.getByRole('button', { name: '기기에서 초안 만들기' });
  const sourceInput = page.getByLabel('문자 내용', { exact: true });
  const draftHeading = page.getByRole('heading', { name: 'AI 초안 확인', exact: true });
  await openDevice();
  await page.context().setOffline(true);
  try {
    const before = requests.length;
    await sourceInput.fill(deviceSource);
    await localSubmit.click();
    await draftHeading.waitFor();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(requests.length, before, 'offline analysis must make no requests');
    assert.equal(await page.getByLabel('방문일', { exact: true }).inputValue(), expectedDates.visitDate);
    assert.equal(await page.getByLabel('리뷰 마감일', { exact: true }).inputValue(), expectedDates.reviewDueDate);
    assert.equal(await page.getByLabel('재지원 가능일', { exact: true }).inputValue(), expectedDates.reapplyDate);
  } finally {
    await page.context().setOffline(false);
  }
  assert.equal((await savedCampaigns()).length, 1);
  const localName = '기기 초안 저장 테스트';
  await page.getByLabel('체험단 이름', { exact: true }).fill(localName);
  await page.getByLabel('상태', { exact: true }).selectOption('APPLIED');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('저장했습니다.', { exact: true }).waitFor();
  await page.reload();
  const records = await savedCampaigns();
  const deviceRecords = records.filter(row => row.name === localName);
  assert.equal(deviceRecords.length, 1);
  for (const [key, value] of Object.entries(expectedDates)) assert.equal(deviceRecords[0][key], value);

  await openDevice();
  await sourceInput.fill(deviceCases.find(row => row[0] === 'ambiguous')[1]);
  await localSubmit.click();
  await page.getByRole('alert').filter({ hasText: '확실한 날짜를 찾지 못했습니다' }).waitFor();
  const oversized = '방문일: 2028-03-01\n' + ' '.repeat(6000) + '\n위 방문은 취소되었습니다.';
  await sourceInput.fill('');
  await sourceInput.focus();
  await page.keyboard.insertText(oversized);
  assert.equal(await sourceInput.inputValue(), oversized);
  await localSubmit.click();
  await page.getByRole('alert').filter({ hasText: '6,000자를 넘습니다' }).waitFor();
  assert.equal(await draftHeading.count(), 0);
  await page.getByRole('button', { name: '직접 등록', exact: true }).click();
  await page.getByRole('heading', { name: '체험단 등록', exact: true }).waitFor();
  await page.getByRole('button', { name: '취소', exact: true }).click();
  assert.equal((await savedCampaigns()).length, 2);
  console.log('Pilot device draft passed: offline, confirmed persistence, abstention and manual recovery');


  const suggestedName = '가상 날짜 확인';
  await page.route('**/api/campaigns/extract', route => route.fulfill({ json: {
    ...draft,
    name: { value: suggestedName, evidence: suggestedName },
    reviewDueDate: { value: null, evidence: '리뷰 마감 12월 23일', suggestedValue: '2026-12-23' },
  } }), { times: 1 });
  await page.getByRole('button', { name: 'AI로 등록' }).click();
  await page.getByRole('button', { name: '스크린샷', exact: true }).click();
  await page.getByLabel('스크린샷', { exact: true }).setInputFiles({
    name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(blankPng, 'base64'),
  });
  await page.getByRole('button', { name: '분석하고 검토하기' }).click();
  await draftHeading.waitFor();
  const reviewInput = page.getByLabel('리뷰 마감일', { exact: true });
  const visitInput = page.getByLabel('방문일', { exact: true });
  assert.equal(await reviewInput.inputValue(), '');
  const originalVisit = await visitInput.inputValue();
  await page.getByRole('button', { name: '연도 확인 후 2026-12-23 입력', exact: true }).click();
  assert.equal(await reviewInput.inputValue(), '2026-12-23');
  assert.equal(await visitInput.inputValue(), originalVisit);
  assert.equal((await savedCampaigns()).some(row => row.name === suggestedName), false);
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('저장했습니다.', { exact: true }).waitFor();
  await page.reload();
  const suggestionSaved = (await savedCampaigns()).find(row => row.name === suggestedName);
  assert.equal(suggestionSaved?.reviewDueDate, '2026-12-23');
  console.log('Pilot date suggestion passed: explicit confirmation, no unrelated input change, persisted after reload');

  await page.getByRole('button', { name: '월간 일정' }).click();
  const preferenceLabel = '계정 이메일로 일정 알림 받기';
  await page.getByRole('checkbox', { name: preferenceLabel }).check();
  await page.getByRole('status').filter({ hasText: '이메일 알림을 켰습니다.' }).waitFor();
  await page.reload();
  await page.getByRole('button', { name: '월간 일정' }).click();
  const preference = page.getByRole('checkbox', { name: preferenceLabel });
  await preference.waitFor();
  assert.equal(await preference.isChecked(), true);
  await preference.uncheck();
  await page.getByRole('status').filter({ hasText: '이메일 알림을 껐습니다.' }).waitFor();

  assert.deepEqual(pageErrors, []);
  console.log('Browser fixture passed: draft, explicit save, duplicate review, image mask, manual fallback, and reminder setting persistence');
} finally {
  await browser.close();
}
