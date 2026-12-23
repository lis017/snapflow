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
  let hold;
  await page.route('**/api/campaigns/extract', async (route) => {
    const request = route.request();
    submitted = {
      contentType: request.headers()['content-type'],
      base64: request.postDataBuffer().toString('base64'),
    };
    if (hold) {
      const current = hold;
      current.started();
      await current.release;
      try {
        await route.fulfill({ json: draft });
      } finally {
        current.finished();
      }
    } else {
      await route.fulfill({ json: draft });
    }
  });

  await page.goto(base.href);
  await page.getByRole('button', { name: '새 계정 만들기' }).click();
  await page.getByLabel('이메일').fill(`smoke-${randomUUID()}@example.test`);
  await page.getByLabel('비밀번호', { exact: true }).fill(randomUUID());
  await page.getByRole('button', { name: '가입하고 시작하기' }).click();

  async function requestTextDraft() {
    await page.getByRole('button', { name: 'AI로 등록' }).click();
    await page.getByLabel('문자 내용').fill(source);
    await page.getByLabel('메시지 작성일 (선택)').fill('2026-12-21');
    await page.getByRole('button', { name: '분석하고 검토하기' }).click();
  }

  async function textDraft() {
    await requestTextDraft();
    await page.getByRole('heading', { name: 'AI 초안 확인' }).waitFor();
  }

  async function savedCampaigns() {
    const response = await page.request.get(new URL('/api/campaigns', base).href);
    assert.equal(response.status(), 200);
    return response.json();
  }

  const draftHeading = page.getByRole('heading', { name: 'AI 초안 확인' });
  for (const action of ['취소', '직접 등록']) {
    const started = Promise.withResolvers();
    const released = Promise.withResolvers();
    const finished = Promise.withResolvers();
    hold = { started: started.resolve, release: released.promise, finished: finished.resolve };
    const extraction = (request) => request.url().endsWith('/api/campaigns/extract');
    const submitted = page.waitForRequest(extraction);
    await requestTextDraft();
    await submitted;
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
        if (action === '취소') await page.getByRole('button', { name: 'AI로 등록' }).waitFor();
        else await page.getByRole('heading', { name: '체험단 등록', exact: true }).waitFor();
      }
    } finally {
      released.resolve();
    }
    await finished.promise;
    hold = undefined;
    if (baselineWait) await draftHeading.waitFor();
    else assert.equal(await draftHeading.count(), 0);
    assert.deepEqual(await savedCampaigns(), []);
    console.log('EXTRACTION_WAIT_REPLAY ' + JSON.stringify({
      mode: baselineWait ? 'baseline' : 'guarded', action, availableWhilePending: available,
      draftAfterRelease: await draftHeading.isVisible(), savedBeforeConfirmation: 0,
    }));
    if (baselineWait || action === '직접 등록') {
      await page.getByRole('button', { name: '취소', exact: true }).click();
    }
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
  await page.getByRole('button', { name: '취소', exact: true }).click();

  await page.unroute('**/api/campaigns/extract');
  await page.getByRole('button', { name: 'AI로 등록' }).click();
  await page.getByLabel('문자 내용').fill(source);
  await page.getByRole('button', { name: '분석하고 검토하기' }).click();
  await page.getByRole('alert').filter({ hasText: '비활성화' }).waitFor();
  await page.getByRole('button', { name: '직접 등록', exact: true }).click();
  await page.getByRole('heading', { name: '체험단 등록' }).waitFor();
  assert.equal((await savedCampaigns()).length, 1);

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
  console.log('Browser fixture passed: cancel and manual fallback during extraction, draft, explicit save, duplicate review, image mask, and reminder setting persistence');
} finally {
  await browser.close();
}
