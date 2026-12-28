import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = process.argv[2];
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
const example = '합성 예시. 과거 달빛서점의 기록.';
const notes = '합성 관찰. 조용한 자리.';
const password = 'synthetic-password';
const browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE });
const context = await browser.newContext({
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'ko-KR',
  serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'],
});

async function post(path, data) {
  const token = await (await context.request.get(base + '/api/auth/csrf')).json();
  return context.request.post(base + '/api' + path, { headers: { [token.headerName]: token.token }, data });
}

async function registerAndLogin(page, email) {
  assert.equal((await post('/auth/register', { email, password })).status(), 201);
  await page.getByLabel('이메일', { exact: true }).fill(email);
  await page.getByLabel('비밀번호', { exact: true }).fill(password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await page.getByRole('heading', { name: '내 체험단' }).waitFor();
}

async function createCampaign(name) {
  const response = await post('/campaigns', { name, status: 'SELECTED', visitDate: '2026-12-30' });
  assert.equal(response.status(), 201);
  return response.json();
}

try {
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(base);
  await registerAndLogin(page, 'draft-mobile@example.test');
  const first = await createCampaign('모바일 합성 일정 1');
  const second = await createCampaign('모바일 합성 일정 2');
  const before = await (await context.request.get(base + '/api/campaigns')).json();
  await page.reload();

  const card = (name) => page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
  const open = (name) => card(name).getByRole('button', { name: '블로그 초안 만들기', exact: true }).click();
  const exampleField = page.getByLabel('내 글 문체 예시');
  const notesField = page.getByLabel('이번 체험 메모');

  await open(first.name);
  assert.equal(await page.getByRole('button', { name: '초안 생성', exact: true }).isDisabled(), true);
  await exampleField.fill(example);
  await notesField.fill(notes);
  await page.getByRole('button', { name: '초안 생성', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: '초안을 만들지 못했어요' }).waitFor();
  assert.equal(await exampleField.inputValue(), example);
  assert.equal(await notesField.inputValue(), notes);
  await page.getByRole('button', { name: '초안 다시 시도', exact: true }).click();
  const title = page.getByLabel('초안 제목');
  const body = page.getByLabel('초안 본문');
  await title.waitFor();
  assert.equal(await title.inputValue(), '합성 제목');
  assert.equal(await body.inputValue(), '조용한 자리에서 [확인 필요]');
  await title.fill('편집한 합성 제목');
  await body.fill('편집한 합성 본문');
  await page.getByRole('button', { name: '제목과 본문 복사' }).click();
  await page.getByText('제목과 본문을 복사했어요.', { exact: true }).waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copied.replaceAll('\r\n', '\n'), '편집한 합성 제목\n\n편집한 합성 본문');
  const viewport = await page.evaluate(() => ({
    width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth,
  }));
  assert.deepEqual(viewport, { width: 390, scrollWidth: 390 });

  await open(second.name);
  assert.equal(await exampleField.inputValue(), example);
  assert.equal(await notesField.inputValue(), '');
  assert.equal(await title.count(), 0);
  await notesField.fill(notes);
  await page.getByRole('button', { name: '초안 생성', exact: true }).click();
  await title.waitFor();
  const after = await (await context.request.get(base + '/api/campaigns')).json();
  assert.deepEqual(after, before);
  const storageRetainsDraft = await page.evaluate((fragments) =>
    [localStorage, sessionStorage].some((storage) =>
      Object.values(storage).some((value) => fragments.some((fragment) => value.includes(fragment)))),
  [example, notes, '합성 제목', '편집한 합성 본문']);
  assert.equal(storageRetainsDraft, false);

  await page.getByRole('button', { name: '로그아웃' }).click();
  await registerAndLogin(page, 'draft-mobile-next@example.test');
  const next = await createCampaign('다른 계정 합성 일정');
  await page.reload();
  await open(next.name);
  assert.equal(await exampleField.inputValue(), '');
  console.log('BLOG_DRAFT_MOBILE viewport=390 overflow_px=0 retry=200 clipboard=edited'
    + ' example_reused=true notes_isolated=true other_account_example_empty=true campaign_delta=0 web_storage=false');
} finally {
  await context.close();
  await browser.close();
}
