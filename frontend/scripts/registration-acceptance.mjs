import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function verifyRegistration(page, month) {
  const endpoint = '/api/campaigns';
  const routePattern = '**' + endpoint;
  const name = '브라우저 검증 체험단';
  const date = month + '-18';
  const updatedDate = month + '-21';
  let submitCount = 0;
  let replay;
  let conflict;

  await page.getByRole('button', { name: '내 체험단', exact: true }).click();
  await page.getByRole('button', { name: '체험단 등록', exact: true }).click();
  await page.getByLabel('체험단 이름', { exact: true }).fill(name);
  await page.getByLabel('방문일', { exact: true }).fill(date);

  await page.route(routePattern, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    submitCount++;
    const original = await route.request().allHeaders();
    const headers = { ...original, 'idempotency-key': original['idempotency-key'] ?? randomUUID() };
    const [first, duplicate] = await Promise.all([route.fetch({ headers }), route.fetch({ headers })]);
    replay = {
      ids: [(await first.json()).id, (await duplicate.json()).id],
      statuses: [first.status(), duplicate.status()],
      keySentByBrowser: Boolean(original['idempotency-key']),
    };
    if (replay.ids[0] === replay.ids[1] && replay.ids[0] != null) {
      const changed = { ...route.request().postDataJSON(), name: '다른 내용' };
      conflict = (await route.fetch({ headers, postData: changed })).status();
    }
    await route.fulfill({ response: first });
  });

  try {
    await page.getByRole('button', { name: '저장', exact: true }).dblclick();
    await page.getByRole('heading', { name, exact: true }).waitFor();
  } finally {
    await page.unroute(routePattern);
  }
  console.log('PASS 등록: 입력한 체험단이 브라우저 목록에 표시됨');

  assert.ok(replay);
  assert.equal(replay.statuses.every((status) => status === 200 || status === 201), true);
  assert.ok(replay.ids[0] != null);
  const persisted = await (await page.request.get(endpoint)).json();
  const matches = persisted.filter((item) => item.name === name);
  assert.equal(matches.length, 1,
    `등록 재전송: 같은 요청 2회 뒤 저장본 1개가 필요하지만 ${matches.length}개 (서버 ID ${replay.ids.join(', ')})`);
  assert.equal(replay.ids[0], replay.ids[1]);
  assert.equal(submitCount, 1);
  assert.equal(replay.keySentByBrowser, true);
  console.log('PASS 중복 방지: 더블클릭 1회 제출, 동일 요청 2회 전송, 저장 1건 및 동일 ID');
  assert.equal(conflict, 409);
  console.log('PASS 키 충돌: 같은 키에 다른 내용은 HTTP 409');

  const { headerName, token } = await (await page.request.get('/api/auth/csrf')).json();
  for (let index = 1; index <= 8; index++) {
    const response = await page.request.post(endpoint, {
      headers: { [headerName]: token, 'Idempotency-Key': randomUUID() },
      data: { name: '편집 화면 이동 검증 ' + index, status: 'APPLIED' },
    });
    assert.equal(response.status(), 201);
  }
  await page.reload();
  const editButton = page.getByRole('button', { name: name + ' 수정', exact: true });
  const editorHeading = page.getByRole('heading', { name: '체험단 수정', exact: true });
  const returnedToCard = () => editButton.evaluate((button) => {
    const bounds = button.getBoundingClientRect();
    return document.activeElement === button && bounds.top >= 0 && bounds.bottom <= innerHeight;
  });
  await editButton.scrollIntoViewIfNeeded();
  assert.ok(await page.getByRole('heading', { name: '내 체험단', exact: true })
    .evaluate((heading) => heading.getBoundingClientRect().bottom <= 0), '목록 상단이 화면 밖이어야 함');
  await editButton.click();
  const entry = await editorHeading.evaluate((heading) => ({
    visible: heading.getBoundingClientRect().top >= 0 && heading.getBoundingClientRect().bottom <= innerHeight,
    focused: document.activeElement === heading,
  }));
  assert.deepEqual(entry, { visible: true, focused: true }, '수정 직후 편집 제목이 화면 안에서 포커스를 받아야 함');
  await page.getByLabel('방문일', { exact: true }).fill(updatedDate);
  await page.getByRole('button', { name: '취소', exact: true }).click();
  assert.equal(await returnedToCard(), true, '취소 뒤 원래 수정 버튼이 화면에 표시되고 포커스 복귀');
  assert.equal((await (await page.request.get(endpoint)).json()).find((item) => item.id === replay.ids[0])?.visitDate, date, '취소 뒤 원래 방문일 유지');
  await editButton.click();
  await page.getByLabel('상태', { exact: true }).selectOption('SELECTED');
  await page.getByLabel('방문일', { exact: true }).fill(updatedDate);
  await page.getByRole('button', { name: '저장', exact: true }).click();
  const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
  await card.getByText('선정', { exact: true }).waitFor();
  const updated = (await (await page.request.get(endpoint)).json()).find((item) => item.id === replay.ids[0]);
  assert.equal(updated?.visitDate, updatedDate, '수정한 방문일을 서버에 저장해야 함');
  await card.getByText(updatedDate, { exact: true }).waitFor();
  assert.equal(await returnedToCard(), true, '저장 뒤 원래 수정 버튼이 화면에 표시되고 포커스 복귀');
  console.log('PASS 수정: 편집 폼 진입, 저장·취소 후 원래 수정 버튼 복귀, 저장 값 확인');

  await page.getByRole('button', { name: '월간 일정', exact: true }).click();
  const event = page.getByRole('listitem').filter({ hasText: name });
  await event.waitFor();
  assert.equal(await event.count(), 1);
  assert.equal(await event.locator('time').getAttribute('datetime'), updatedDate);
  console.log('PASS 일정: 변경된 방문일에만 해당 체험단 1건 표시');

  if (process.env.REGISTRATION_SCREENSHOT) {
    await page.screenshot({ path: process.env.REGISTRATION_SCREENSHOT, fullPage: true });
  }
  console.log('Registration acceptance: 5/5');
}
