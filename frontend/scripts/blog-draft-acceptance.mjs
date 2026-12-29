import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const base = process.argv[2];
const personalOnly = process.argv.includes('--personal-only');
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
  if (personalOnly) await page.route('**/api/campaigns/blog-draft/availability', (route) => route.fulfill({
    json: { enabled: false, openRouter: false, connected: false },
  }));
  await page.reload();

  const card = (name) => page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
  const open = (name) => card(name).getByRole('button', { name: '블로그 초안 만들기', exact: true }).click();
  const exampleField = page.getByLabel('내 글 문체 예시');
  const notesField = page.getByLabel('이번 체험 메모');

  await open(first.name);
  if (personalOnly) {
    const requests = [];
    page.on('request', (request) => requests.push(request));
    assert.equal(await page.getByRole('button', { name: '초안 생성', exact: true }).count(), 0);
    const copy = page.getByRole('button', { name: '내 AI 요청문 복사', exact: true });
    assert.equal(await copy.isDisabled(), true);
    await notesField.fill(notes);
    await copy.click();
    const prompt = page.getByLabel('내 AI에 붙여넣을 요청문');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /한국어 블로그 후기/);
    assert.ok(copied.includes(first.name) && copied.includes(notes));
    assert.equal(await prompt.inputValue(), copied.replaceAll('\r\n', '\n'));
    for (const [name, url] of [['ChatGPT 열기', 'https://chatgpt.com/'], ['Gemini 열기', 'https://gemini.google.com/']]) {
      const link = page.getByRole('link', { name, exact: true });
      assert.equal(await link.getAttribute('href'), url);
      assert.equal(await link.getAttribute('target'), '_blank');
    }
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error('Synthetic clipboard denied'); }; });
    await exampleField.fill(example);
    assert.equal(await prompt.count(), 0);
    assert.equal(await page.getByText('요청문을 복사했어요. 내 AI 도구에 붙여넣어 주세요.', { exact: true }).count(), 0);
    await copy.click();
    await page.getByText('자동 복사가 어려워요. 아래 요청문을 선택해 복사해 주세요.', { exact: true }).waitFor();
    assert.ok((await prompt.inputValue()).includes(example));
    await open(second.name);
    assert.equal(await notesField.inputValue(), '');
    assert.equal(await prompt.count(), 0);
    assert.equal(requests.some((request) => request.method() === 'POST' || !request.url().startsWith(base + '/')), false);
    assert.deepEqual(await (await context.request.get(base + '/api/campaigns')).json(), before);
    console.log('PERSONAL_AI_DRAFT viewport=390 clipboard=verified denied=manual links=fixed prompt_network=0');
  } else {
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
  }
} finally {
  await context.close();
  await browser.close();
}
