import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function verifyRegistration(page, month, {
  ticket = process.env.REGISTRATION_TICKET,
  screenshot = process.env.REGISTRATION_SCREENSHOT,
} = {}) {
  const endpoint = '/api/campaigns';
  const routePattern = '**' + endpoint;
  const name = '브라우저 검증 체험단';
  const date = month + '-18';
  const updatedDate = month + '-21';
  let submitCount = 0;
  let replay;
  let conflict;

  console.log('REGISTRATION_CHECK_START create');
  assert.equal(page.viewportSize()?.width, 390, '등록은 390px 모바일 화면에서 검증해야 함');
  await page.getByRole('button', { name: '내 체험단', exact: true }).click();
  await page.getByRole('button', { name: '체험단 등록', exact: true }).click();
  const nameInput = page.getByLabel('체험단 이름', { exact: true });
  if (ticket === 'name-autocomplete-off') {
    const off = await nameInput.getAttribute('autocomplete') === 'off';
    console.log('REGISTRATION_TICKET_CHECK ' + (off ? 'passed' : 'failed'));
    assert.equal(off, true, '체험단 이름의 자동완성 속성은 off여야 함');
  }
  await nameInput.fill(name);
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
  console.log('PASS 등록: 390px 모바일 화면에서 입력한 체험단이 목록에 표시됨');

  console.log('REGISTRATION_CHECK_START concurrent-replay');
  assert.ok(replay);
  assert.equal(replay.statuses.every((status) => status === 200 || status === 201), true);
  assert.ok(replay.ids[0] != null);
  const persisted = await (await page.request.get(endpoint)).json();
  const matches = persisted.filter((item) => item.name === name);
  assert.equal(matches.length, 1,
    `등록 재전송: 같은 요청 2회 뒤 저장본 1개가 필요하지만 ${matches.length}개 (서버 ID ${replay.ids.join(', ')})`);
  assert.equal(replay.ids[0], replay.ids[1]);
  assert.equal(submitCount, 1);
  assert.equal(replay.keySentByBrowser, true, '병렬 재전송은 브라우저가 보낸 Idempotency-Key로 확인해야 함');
  console.log('PASS 중복 방지: 더블클릭 1회 제출, 동일 요청 2회 병렬 전송, 저장 1건 및 동일 ID');
  console.log('REGISTRATION_CHECK_START key-conflict');
  assert.equal(conflict, 409);
  console.log('PASS 키 충돌: 같은 키에 다른 내용은 HTTP 409');

  console.log('REGISTRATION_CHECK_START edit');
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
  assert.equal(await editButton.evaluate((button) => document.activeElement === button), true, '취소 뒤 원래 수정 버튼에 포커스 복귀');
  assert.equal((await (await page.request.get(endpoint + '/' + replay.ids[0])).json()).visitDate, date, '취소 뒤 원래 방문일 유지');
  const staleContext = ticket === 'campaign-stale-edit'
    ? await page.context().browser().newContext({
      baseURL: page.url(),
      storageState: await page.context().storageState(),
      viewport: page.viewportSize(),
    })
    : null;
  const stalePage = staleContext ? await staleContext.newPage() : null;
  let beforeEdit;
  if (stalePage) {
    await stalePage.goto(page.url());
    beforeEdit = await (await stalePage.request.get(endpoint + '/' + replay.ids[0])).json();
    await stalePage.getByRole('button', { name: name + ' 수정', exact: true }).click();
    await stalePage.getByLabel('체험단 이름', { exact: true }).fill('다른 탭에서 수정');
  }
  await editButton.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await nameInput.evaluate((input) => document.activeElement === input), true, '키보드로 수정한 뒤 첫 입력에 접근');
  await page.getByLabel('상태', { exact: true }).selectOption('SELECTED');
  await page.getByLabel('방문일', { exact: true }).fill(updatedDate);
  await page.getByRole('button', { name: '저장', exact: true }).click();
  const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
  await card.getByText('선정', { exact: true }).waitFor();
  const updated = (await (await page.request.get(endpoint)).json()).find((item) => item.id === replay.ids[0]);
  assert.equal(updated?.status, 'SELECTED', '수정한 상태를 서버에 저장해야 함');
  assert.equal(updated?.visitDate, updatedDate, '수정한 방문일을 서버에 저장해야 함');
  await card.getByText(updatedDate, { exact: true }).waitFor();
  assert.equal(await editButton.evaluate((button) => document.activeElement === button), true, '저장 뒤 원래 수정 버튼에 포커스 복귀');
  console.log('PASS 수정: 긴 목록의 편집 진입·키보드 이동·저장 및 취소 후 포커스 복귀, 목록과 조회 API의 저장 값 일치');

  if (stalePage) {
    try {
      const response = stalePage.waitForResponse((reply) =>
        new URL(reply.url()).pathname === endpoint + '/' + replay.ids[0] && reply.request().method() === 'PUT');
      await stalePage.getByRole('button', { name: '저장', exact: true }).click();
      assert.equal((await response).status(), 412);
      await stalePage.getByRole('alert').filter({ hasText: '다른 화면에서 먼저 저장했습니다.' }).waitFor();
      assert.equal(await stalePage.getByLabel('체험단 이름', { exact: true }).inputValue(), '다른 탭에서 수정');
      assert.ok(beforeEdit.editTag);
      assert.notEqual(updated.editTag, beforeEdit.editTag);
      // The MySQL rollout replay changes values on the old server with the version held.
      // Give the browser the same response shape while keeping this run on one server.
      await stalePage.route('**' + endpoint + '/' + replay.ids[0], async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), version: beforeEdit.version } });
      });
      await stalePage.getByRole('button', { name: '최신 내용 불러오기', exact: true }).click();
      const freshDate = stalePage.getByLabel('방문일', { exact: true });
      await stalePage.waitForFunction((latestDate) =>
        document.querySelector('#campaign-visit')?.value === latestDate, updatedDate);
      assert.equal(await freshDate.inputValue(), updatedDate);
      await stalePage.getByLabel('상태', { exact: true }).selectOption('VISITED');
      await stalePage.getByRole('button', { name: '저장', exact: true }).click();
      await stalePage.getByText('저장했습니다.', { exact: true }).waitFor();
      const resumedResponse = await stalePage.request.get(endpoint + '/' + replay.ids[0]);
      assert.equal(resumedResponse.status(), 200);
      const resumed = await resumedResponse.json();
      assert.equal(resumed.name, name);
      assert.equal(resumed.status, 'VISITED');
      assert.equal(resumed.visitDate, updatedDate);
      console.log('REGISTRATION_TICKET_CHECK passed');
    } finally {
      await staleContext.close();
    }
  }

  console.log('REGISTRATION_CHECK_START schedule');
  await page.getByRole('button', { name: '월간 일정', exact: true }).click();
  const event = page.getByRole('listitem').filter({ hasText: name });
  await event.waitFor();
  assert.equal(await event.count(), 1);
  assert.equal(await event.locator('time').getAttribute('datetime'), updatedDate);
  console.log('PASS 일정: 변경된 방문일에만 해당 체험단 1건 표시');

  if (screenshot) {
    await page.screenshot({ path: screenshot, fullPage: true });
  }
  console.log('Registration acceptance: 5/5');
  return { name, date: updatedDate };
}
