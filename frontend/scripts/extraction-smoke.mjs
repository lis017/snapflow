import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const { SMOKE_BASE_URL, BROWSER_EXECUTABLE, EXTRACTION_WAIT_BASELINE } = process.env;
const baselineWait = EXTRACTION_WAIT_BASELINE === '1';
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
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(7000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  let submitted;
  let draftResponse = draft;
  let extractionRequests = 0;
  let availability = 'ready';
  await page.route('**/api/campaigns/extract/availability', route => availability === 'failed'
    ? route.fulfill({ status: 502 })
    : route.fulfill({ json: { state: availability } }));
  let hold;
  await page.route('**/api/campaigns/extract', async (route) => {
    extractionRequests++;
    const request = route.request();
    submitted = {
      contentType: request.headers()['content-type'],
      base64: request.postDataBuffer().toString('base64'),
    };
    const current = hold;
    current?.started();
    await current?.release;
    try {
      await route.fulfill({ json: draftResponse });
    } finally {
      current?.finished();
    }
  });

  await page.goto(base.href);
  await page.getByRole('button', { name: '새 계정 만들기' }).click();
  await page.getByLabel('이메일').fill(`smoke-${randomUUID()}@example.test`);
  await page.getByLabel('비밀번호', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '가입하고 시작하기' }).click();

  const blankPng = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 100;
    const context = canvas.getContext('2d');
    context.fillStyle = 'white';
    context.fillRect(0, 0, 100, 100);
    return canvas.toDataURL().split(',')[1];
  });
  const image = { name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(blankPng, 'base64') };
  const startExtractionName = baselineWait ? 'AI로 등록' : '스크린샷으로 등록';
  const startExtraction = page.getByRole('button', { name: startExtractionName, exact: true });
  const photo = page.getByLabel('사진 선택하고 분석', { exact: true });
  const draftHeading = page.getByRole('heading', { name: 'AI 초안 확인' });
  await startExtraction.waitFor();
  const registrationActions = page.locator('.section-heading')
    .filter({ has: page.getByRole('heading', { name: '내 체험단', exact: true }) })
    .getByRole('button');
  const actionLabels = await registrationActions.allTextContents();
  const expectedActions = baselineWait ? ['체험단 등록', startExtractionName] : [startExtractionName, '체험단 등록'];
  assert.deepEqual(actionLabels, expectedActions);
  assert.equal(await startExtraction.evaluate(button => button.classList.contains('primary')), true);

  async function requestTextDraft(message = source) {
    await startExtraction.click();
    await page.getByRole('button', { name: '텍스트', exact: true }).click();
    await page.getByLabel('문자 내용').fill(message);
    await page.getByLabel('메시지 작성일 (선택)').fill('2026-12-21');
    await page.getByRole('button', { name: '분석하고 검토하기' }).click();
  }

  async function textDraft(message = source) {
    await requestTextDraft(message);
    await draftHeading.waitFor();
  }

  const cases = [
    ['text', '취소'], ['text', '직접 등록'],
    ['photo', '취소'], ['photo', '직접 등록'],
  ];
  for (const [input, action] of cases) {
    const started = Promise.withResolvers();
    const released = Promise.withResolvers();
    const finished = Promise.withResolvers();
    hold = { started: started.resolve, release: released.promise, finished: finished.resolve };
    const extraction = (request) => request.url().endsWith('/api/campaigns/extract');
    const request = page.waitForRequest(extraction);
    const requestsBefore = extractionRequests;
    if (input === 'text') await requestTextDraft();
    else {
      await startExtraction.click();
      await photo.setInputFiles(image);
    }
    await request;
    await started.promise;
    const button = page.getByRole('button', { name: action, exact: true });
    const available = await button.isEnabled();
    try {
      assert.equal(available, !baselineWait);
      if (!baselineWait) {
        const [aborted] = await Promise.all([
          page.waitForEvent('requestfailed', { predicate: extraction }),
          button.click(),
        ]);
        assert.match(aborted.failure().errorText, /ERR_ABORTED/);
        if (action === '취소') await startExtraction.waitFor();
        else await page.getByRole('heading', { name: '체험단 등록', exact: true }).waitFor();
      }
    } finally {
      released.resolve();
    }
    await finished.promise;
    hold = undefined;
    if (baselineWait) await draftHeading.waitFor();
    else assert.equal(await draftHeading.count(), 0);
    assert.equal(extractionRequests, requestsBefore + 1);
    assert.deepEqual(await savedCampaigns(), []);
    console.log('EXTRACTION_WAIT_REPLAY ' + JSON.stringify({
      mode: baselineWait ? 'baseline' : 'guarded', input, action, availableWhilePending: available,
      draftAfterRelease: await draftHeading.isVisible(), savedBeforeConfirmation: 0,
    }));
    if (baselineWait || action === '직접 등록') {
      await page.getByRole('button', { name: '취소', exact: true }).click();
    }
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
  await page.getByLabel('체험단 이름', { exact: true }).fill('가상  체험단');
  await page.getByLabel('상태', { exact: true }).selectOption('VISITED');
  await page.getByLabel('방문일', { exact: true }).fill('2026-12-19');
  await page.getByLabel('리뷰 마감일', { exact: true }).fill('2026-12-21');
  await page.getByLabel('재지원 가능일', { exact: true }).fill('2027-01-02');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('저장했습니다.', { exact: true }).waitFor();
  const [registered] = await savedCampaigns();
  assert.equal(registered.reviewDueDate, '2026-12-21');
  const csrf = await page.request.get(new URL('/api/auth/csrf', base).href);
  assert.equal(csrf.status(), 200);
  const { headerName, token } = await csrf.json();
  // The API accepts a name that a browser text input cannot present verbatim.
  const storedName = '\u00a0' + registered.name.replace('  ', '\n') + '\u00a0';
  const seeded = await page.request.put(new URL('/api/campaigns/' + registered.id, base).href, {
    headers: { [headerName]: token, 'If-Match': '"' + (registered.editTag ?? registered.version) + '"' },
    data: {
      name: storedName, status: registered.status, visitDate: registered.visitDate,
      reviewDueDate: registered.reviewDueDate, reapplyDate: registered.reapplyDate,
    },
  });
  assert.equal(seeded.status(), 200);
  const original = await seeded.json();
  assert.equal(original.name, storedName);
  await page.reload();

  const duplicates = page.getByRole('region', { name: '기존 등록 확인' });
  const edits = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/campaigns/' + original.id) {
      edits.push(request);
    }
  });
  async function chooseExisting() {
    await textDraft();
    await duplicates.getByRole('button', { name: /가상\s+체험단 수정/ }).click();
  }
  const reviewInput = page.getByLabel('리뷰 마감일', { exact: true });
  const cancelEdit = page.getByRole('button', { name: '취소', exact: true });
  await chooseExisting();
  const displayedName = original.name.replace(/[\r\n]/g, '');
  const preserved = [displayedName, original.status, original.visitDate, original.reapplyDate];
  const displayed = await Promise.all(['체험단 이름', '상태', '방문일', '재지원 가능일']
    .map(label => page.getByLabel(label, { exact: true }).inputValue()));
  console.log('REVIEW_DEADLINE_REPLAY ' + JSON.stringify({
    unchangedFields: displayed.filter((value, index) => value === preserved[index]).length,
    writesBeforeConfirmation: edits.length,
  }));
  assert.deepEqual(displayed, preserved);
  assert.equal(await reviewInput.inputValue(), draft.reviewDueDate.value);
  await page.getByText('기존 마감일 2026-12-21 · 제안 마감일 2026-12-22', { exact: true }).waitFor();
  await page.getByText('근거 · 내일', { exact: true }).waitFor();
  assert.equal(edits.length, 0);
  assert.deepEqual(await savedCampaigns(), [original]);
  await cancelEdit.click();

  for (const unconfirmed of [{ value: null, evidence: '확인 필요' }, { value: '2026-12-22', evidence: null }]) {
    draftResponse = { ...draft, reviewDueDate: unconfirmed };
    await chooseExisting();
    assert.equal(await reviewInput.inputValue(), original.reviewDueDate);
    await cancelEdit.click();
  }
  draftResponse = draft;
  await chooseExisting();
  assert.equal(edits.length, 0);
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByText('저장했습니다.', { exact: true }).waitFor();
  assert.equal(edits.length, 1);
  assert.equal(edits[0].headers()['if-match'], '"' + (original.editTag ?? original.version) + '"');
  const expectedEdit = {
    name: original.name, status: original.status, visitDate: original.visitDate,
    reviewDueDate: draft.reviewDueDate.value, reapplyDate: original.reapplyDate,
  };
  assert.deepEqual(edits[0].postDataJSON(), expectedEdit);
  const updated = await savedCampaigns();
  assert.equal(updated.length, 1);
  for (const [field, value] of Object.entries(expectedEdit)) assert.equal(updated[0][field], value);

  await startExtraction.click();
  await page.getByRole('button', { name: '사진 가리기', exact: true }).click();
  await page.getByLabel('스크린샷', { exact: true }).setInputFiles(image);
  const preview = page.locator('canvas[aria-label="전송할 스크린샷"]');
  await preview.waitFor();
  const bounds = await preview.boundingBox();
  await page.mouse.move(bounds.x + 20, bounds.y + 20);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 80, bounds.y + 80);
  await page.mouse.up();
  await page.getByLabel('메시지 작성일 (선택)').fill('2026-12-21');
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
  const maskedSubmission = submitted;
  const attemptsBeforeReanalysis = extractionRequests;
  const maskedName = page.getByRole('table', { name: '등록 초안' }).getByLabel('체험단 이름', { exact: true });
  await maskedName.fill('사용자가 확인 중인 이름');
  const reanalyze = page.getByRole('button', { name: '사진 재분석', exact: true });
  const reanalyzedName = '재분석으로 확인한 가상 체험단';
  let explicitAttempts = 0;
  await page.route('**/api/campaigns/extract', async (route) => {
    const request = route.request();
    const form = await new Response(request.postDataBuffer(), {
      headers: { 'Content-Type': request.headers()['content-type'] },
    }).formData();
    const original = await new Response(Buffer.from(maskedSubmission.base64, 'base64'), {
      headers: { 'Content-Type': maskedSubmission.contentType },
    }).formData();
    assert.equal(form.get('reanalyze'), 'true');
    assert.equal(original.has('reanalyze'), false);
    assert.equal(form.get('referenceDate'), '2026-12-21');
    assert.deepEqual(Buffer.from(await form.get('image').arrayBuffer()),
      Buffer.from(await original.get('image').arrayBuffer()));
    explicitAttempts++;
    if (explicitAttempts === 1) await route.fulfill({ status: 502 });
    else await route.fulfill({ json: { ...draft, name: { value: reanalyzedName, evidence: reanalyzedName } } });
  }, { times: 2 });
  await reanalyze.click();
  await page.getByRole('alert').filter({ hasText: '사진을 재분석하지 못했습니다' }).waitFor();
  assert.equal(await maskedName.inputValue(), '사용자가 확인 중인 이름');
  await reanalyze.click();
  await page.waitForFunction((name) => document.querySelector('#campaign-name')?.value === name, reanalyzedName);
  assert.equal(await reanalyze.count(), 0);
  assert.equal(await draftHeading.evaluate((heading) => heading === document.activeElement), true);
  assert.equal(explicitAttempts, 2);
  assert.equal(extractionRequests, attemptsBeforeReanalysis);
  console.log('PHOTO_REANALYSIS_BROWSER originalMaskAndDatePreserved draftRetainedOnError=true draftUpdatedOnSuccess=true');
  await page.getByRole('button', { name: '취소', exact: true }).click();

  const beforePhoto = extractionRequests;
  await startExtraction.click();
  await photo.waitFor();
  assert.equal(extractionRequests, beforePhoto);
  await photo.setInputFiles({ name: 'invalid.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic') });
  await page.getByRole('alert').filter({ hasText: '5MB 이하' }).waitFor();
  assert.equal(extractionRequests, beforePhoto);
  await photo.setInputFiles(image);
  const table = page.getByRole('table', { name: '등록 초안' });
  await table.waitFor();
  assert.equal(extractionRequests, beforePhoto + 1);
  assert.equal((await savedCampaigns()).length, 1);
  assert.equal(await table.getByLabel('체험단 이름', { exact: true }).inputValue(), draft.name.value);
  assert.equal(await table.getByLabel('재지원 가능일', { exact: true }).inputValue(), '');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await table.getByLabel('체험단 이름', { exact: true }).fill('사진으로 등록한 가상 체험단');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByRole('heading', { name: '사진으로 등록한 가상 체험단' }).waitFor();
  assert.equal((await savedCampaigns()).length, 2);
  console.log('SCREENSHOT_REGISTRATION ' + JSON.stringify({
    viewport: page.viewportSize().width, actionLabels, photoEntryClicks: 1,
    requestsBeforeFileSelection: 0, savedBeforeConfirmation: 0, savedAfterConfirmation: 1,
  }));

  for (const [state, message] of [
    ['disabled', '비활성화'],
    ['quota_exhausted', 'AI 분석 요청 한도'],
  ]) {
    availability = state;
    const before = extractionRequests;
    await startExtraction.click();
    await page.getByRole('alert').filter({ hasText: message }).waitFor();
    assert.equal(await photo.count(), 0);
    await page.getByRole('button', { name: '직접 등록', exact: true }).click();
    await page.getByRole('heading', { name: '체험단 등록', exact: true }).waitFor();
    assert.equal(extractionRequests, before);
    assert.equal((await savedCampaigns()).length, 2);
    await page.getByRole('button', { name: '취소', exact: true }).click();
  }
  availability = 'failed';
  await startExtraction.click();
  await page.getByRole('alert').filter({ hasText: '분석 가능 여부를 확인할 수 없습니다' }).waitFor();
  assert.equal(await photo.count(), 0);
  availability = 'ready';
  await page.getByRole('button', { name: '다시 확인' }).click();
  await photo.waitFor();
  await page.getByRole('button', { name: '취소', exact: true }).click();

  await page.unroute('**/api/campaigns/extract');
  await page.route('**/api/campaigns/extract', (route) => route.fulfill({ status: 429 }));
  await requestTextDraft();
  await page.getByRole('alert').filter({ hasText: 'AI 분석 요청 한도' }).waitFor();
  await page.getByRole('button', { name: '직접 등록', exact: true }).click();
  await page.getByRole('heading', { name: '체험단 등록' }).waitFor();
  assert.equal((await savedCampaigns()).length, 2);
  await page.getByRole('button', { name: '취소', exact: true }).click();

  await page.unroute('**/api/campaigns/extract');
  await startExtraction.click();
  await photo.setInputFiles(image);
  await page.getByRole('alert').filter({ hasText: '비활성화' }).waitFor();
  await page.getByRole('button', { name: '직접 등록', exact: true }).click();
  await page.getByRole('heading', { name: '체험단 등록' }).waitFor();
  assert.equal((await savedCampaigns()).length, 2);

  await page.getByRole('button', { name: '취소', exact: true }).click();
  await page.unroute('**/api/campaigns/extract/availability');
  await startExtraction.click();
  await page.getByRole('alert').filter({ hasText: '비활성화' }).waitFor();
  assert.equal(await photo.count(), 0);
  await page.getByRole('button', { name: '직접 등록', exact: true }).click();
  await page.getByRole('heading', { name: '체험단 등록' }).waitFor();
  assert.equal((await savedCampaigns()).length, 2);

  await page.getByRole('button', { name: '취소', exact: true }).click();
  await page.route('**/api/campaigns/extract/availability', (route) => route.fulfill({ json: { state: 'ready' } }));
  const unconfirmed = JSON.parse(await readFile(fixture('draft-review-unconfirmed-status.json'), 'utf8'));
  await page.route('**/api/campaigns/extract', (route) => route.fulfill({ json: unconfirmed }));
  await textDraft();
  const statusField = page.getByRole('table', { name: '등록 초안' }).getByLabel('상태', { exact: true });
  assert.equal(await statusField.inputValue(), '');
  let creates = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url() === new URL('/api/campaigns', base).href) creates++;
  });
  await page.getByRole('button', { name: '저장', exact: true }).click();
  assert.equal(await statusField.evaluate((field) => field.validity.valueMissing), true);
  assert.equal((await savedCampaigns()).length, 2);
  assert.equal(creates, 0);
  await page.getByRole('table', { name: '등록 초안' }).getByLabel('체험단 이름', { exact: true }).fill('상태를 확인한 가상 체험단');
  await statusField.selectOption('SELECTED');
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByRole('heading', { name: '상태를 확인한 가상 체험단' }).waitFor();
  assert.equal(creates, 1);
  assert.equal((await savedCampaigns()).find((item) => item.name === '상태를 확인한 가상 체험단').status, 'SELECTED');
  console.log('TEXT_STATUS_BROWSER unconfirmedCreates=0 explicitCreates=1');

  const structuredSource = (await readFile(fixture('structured-message.txt'), 'utf8')).trimEnd();
  const structuredDraft = JSON.parse(await readFile(fixture('draft-structured.json'), 'utf8'));
  await page.route('**/api/campaigns/extract', async (route) => {
    assert.ok(route.request().postDataBuffer().includes(Buffer.from(structuredSource.split('\n')[0].trim())));
    await route.fulfill({ json: structuredDraft });
  });
  const savedBeforeStructured = await savedCampaigns();
  await textDraft(structuredSource);
  assert.deepEqual(await savedCampaigns(), savedBeforeStructured);
  const fields = page.getByRole('table', { name: '등록 초안' });
  for (const [label, field] of [
    ['체험단 이름', 'name'], ['상태', 'status'], ['방문일', 'visitDate'],
    ['리뷰 마감일', 'reviewDueDate'], ['재지원 가능일', 'reapplyDate'],
  ]) {
    assert.equal(await fields.getByLabel(label, { exact: true }).inputValue(), structuredDraft[field].value);
    await fields.getByText(`근거 · ${structuredDraft[field].evidence}`, { exact: true }).waitFor();
  }
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByRole('heading', { name: structuredDraft.name.value, exact: true }).waitFor();
  const savedAfterStructured = await savedCampaigns();
  assert.equal(savedAfterStructured.length, savedBeforeStructured.length + 1);
  assert.equal(savedAfterStructured.find((item) => item.name === structuredDraft.name.value).reviewDueDate,
    structuredDraft.reviewDueDate.value);
  console.log('STRUCTURED_TEXT_BROWSER fields=5/5 evidence=5/5 savedBeforeConfirm=0 savedAfterConfirm=1');

  await page.unroute('**/api/campaigns/extract');
  const photoAttempts = [];
  await page.route('**/api/campaigns/extract', async (route) => {
    const request = route.request();
    const form = await new Response(request.postDataBuffer(), {
      headers: { 'Content-Type': request.headers()['content-type'] },
    }).formData();
    photoAttempts.push(Buffer.from(await form.get('image').arrayBuffer()));
    if (photoAttempts.length === 1) await route.fulfill({ status: 502 });
    else await route.fulfill({ json: draft });
  });
  await startExtraction.click();
  await photo.setInputFiles(image);
  await page.getByRole('alert').filter({ hasText: '분석에 실패했습니다.' }).waitFor();
  assert.equal(photoAttempts.length, 1);
  assert.deepEqual(await savedCampaigns(), savedAfterStructured);
  const retryPhoto = page.getByRole('button', { name: '사진 분석 다시 시도', exact: true });
  const canRetry = await retryPhoto.isVisible();
  console.log('PHOTO_RETRY_AFTER_502 ' + JSON.stringify({
    retryButton: canRetry, requests: photoAttempts.length, saved: 0,
  }));
  assert.equal(canRetry, true, 'A transient photo analysis failure should be recoverable without reselecting the photo.');
  await retryPhoto.click();
  await draftHeading.waitFor();
  assert.equal(photoAttempts.length, 2);
  assert.deepEqual(photoAttempts[1], photoAttempts[0]);
  assert.deepEqual(await savedCampaigns(), savedAfterStructured);
  const recoveredName = '다시 분석한 가상 체험단';
  await table.getByLabel('체험단 이름', { exact: true }).fill(recoveredName);
  await page.getByRole('button', { name: '저장', exact: true }).click();
  await page.getByRole('heading', { name: recoveredName, exact: true }).waitFor();
  assert.equal((await savedCampaigns()).length, savedAfterStructured.length + 1);
  console.log('PHOTO_RETRY_BROWSER requests=2 sameImage=true savedBeforeConfirm=0 savedAfterConfirm=1');

  await page.unroute('**/api/campaigns/extract');
  await page.route('**/api/campaigns/extract', route => route.fulfill({ status: 429 }));
  await startExtraction.click();
  await photo.setInputFiles(image);
  await page.getByRole('alert').filter({ hasText: 'AI 분석 요청 한도' }).waitFor();
  assert.equal(await retryPhoto.count(), 0);
  await page.getByRole('button', { name: '취소', exact: true }).click();
  console.log('PHOTO_QUOTA_BROWSER retryButton=false');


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
  console.log('Browser fixture passed: pending text/photo, draft, explicit save, duplicate review, image mask, direct photo table and save, manual fallback, and reminder setting persistence');
} finally {
  await browser.close();
}
