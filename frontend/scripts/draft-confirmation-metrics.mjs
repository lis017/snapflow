import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, workspace = process.cwd()] = process.argv.slice(2);
assert.ok(['baseline', 'candidate'].includes(mode));
const { BROWSER_EXECUTABLE, JAVA_HOME } = process.env;
assert.ok(BROWSER_EXECUTABLE && JAVA_HOME, 'Set BROWSER_EXECUTABLE and JAVA_HOME');
const root = resolve(workspace);
const { chromium } = await import(pathToFileURL(join(root, 'frontend/node_modules/playwright-core/index.mjs')).href);
const fixture = JSON.parse(await readFile(join(root, 'backend/src/test/resources/extraction/draft-review.json'), 'utf8'));
const synth = '시험용 체험단 저장 계측';
const header = 'x-snapflow-draft-review';

async function freePort() {
  const handle = createServer();
  await new Promise((done, reject) => {
    handle.once('error', reject);
    handle.listen(0, '127.0.0.1', done);
  });
  const { port } = handle.address();
  await new Promise((done, reject) => handle.close(error => error ? reject(error) : done()));
  return port;
}

const operationsPort = await freePort();
const java = join(JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
const safeEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => /^(PATH|SystemRoot|windir|TEMP|TMP|TMPDIR|LANG|LC_ALL|JDK_JAVA_OPTIONS)$/i.test(key)));
const app = spawn(java, [
  '-jar', 'target/browser-workspace/browser-workspace.jar',
  '--spring.config.location=classpath:/application.properties',
  '--server.address=127.0.0.1', '--server.port=0',
  `--management.server.port=${operationsPort}`,
  '--management.server.address=127.0.0.1', '--management.endpoints.web.exposure.include=prometheus',
  '--spring.datasource.url=jdbc:h2:mem:draft-metrics;MODE=MySQL;DB_CLOSE_DELAY=-1',
  '--spring.datasource.username=sa',
  '--spring.web.resources.static-locations=file:../frontend/dist/',
  '--app.extraction.api-key=', '--app.reminders.api-key=', '--app.reminders.scheduler-enabled=false',
], {cwd: join(root, 'backend'), env: safeEnv, windowsHide: true});
let browser;
try {
  const port = await new Promise((done, reject) => {
    let output = '';
    const fail = error => {clearTimeout(timer); reject(error);};
    const timer = setTimeout(() => fail(new Error('Timed out waiting for synthetic Spring app')), 25000);
    app.once('error', fail);
    app.once('exit', code => fail(new Error(`Spring exited ${code}\n${output.slice(-2400)}`)));
    app.stderr.resume();
    app.stdout.on('data', chunk => {
      output = (output + chunk).slice(-5000);
      const matches = [...output.matchAll(/Tomcat started on port (\d+)/g)];
      if (output.includes('Started SchedulerApplication') && matches.length >= 2) {
        clearTimeout(timer);
        done(Number(matches[0][1]));
      }
    });
  });
  const base = `http://127.0.0.1:${port}`;
  async function collect() {
    const scrape = await fetch(`http://127.0.0.1:${operationsPort}/actuator/prometheus`);
    assert.equal(scrape.status, 200);
    const rows = (await scrape.text()).split('\n').filter(line => line.startsWith('snapflow_extraction_confirmation'));
    assert.ok(!rows.join('\n').includes('invalid-fixture-label'));
    return Object.fromEntries(rows.map(line => {
      const [metric, count] = line.trim().split(/\s+/);
      return [metric, Number(count)];
    }));
  }
  const before = await collect();
  assert.equal(Object.keys(before).length, mode === 'candidate' ? 27 : 0);
  assert.equal(Object.values(before).reduce((total, count) => total + count, 0), 0);

  browser = await chromium.launch({ executablePath: BROWSER_EXECUTABLE });
  const page = await browser.newPage({ viewport: {width: 390, height: 844} });
  page.setDefaultTimeout(8000);
  await page.route('**/api/campaigns/extract/availability', route => route.fulfill({json: {state:'ready'}}));
  let draftResponse = fixture;
  await page.route('**/api/campaigns/extract', route => route.fulfill({json: draftResponse}));
  await page.goto(base);
  await page.getByRole('button', {name: '새 계정 만들기'}).click();
  await page.getByLabel('이메일').fill(`draft-${randomUUID()}@example.test`);
  await page.getByLabel('비밀번호', {exact: true}).fill(randomUUID());
  await page.getByRole('button', {name: '가입하고 시작하기'}).click();
  const draftHeading = page.getByRole('heading', {name:'AI 초안 확인'});
  const save = page.getByRole('button', {name:'저장', exact:true});
  const saved = page.getByText('저장했습니다.', {exact:true});
  const creates = request => request.method() === 'POST' && request.url() === base + '/api/campaigns';
  async function confirm() {
    const [request] = await Promise.all([page.waitForRequest(creates), save.click()]);
    await saved.waitFor();
    return request;
  }
  async function startText() {
    await page.getByRole('button', {name:/^(AI로 등록|스크린샷으로 등록)$/}).click();
    await page.getByRole('button', {name:'텍스트', exact:true}).click();
    await page.getByLabel('문자 내용').fill(synth);
    await page.getByRole('button', {name:'분석하고 검토하기'}).click();
    await draftHeading.waitFor();
  }
  await startText();
  await page.getByLabel('방문일', {exact:true}).fill('');
  await page.getByLabel('리뷰 마감일', {exact:true}).fill('2026-12-23');
  await page.getByLabel('재지원 가능일', {exact:true}).fill('2026-12-27');
  const first = await confirm();
  const firstHeaders = await first.allHeaders();
  assert.equal(firstHeaders[header], mode === 'candidate' ? 'v1.KKRCF' : undefined);
  assert.equal(first.postDataJSON().reviewDueDate, '2026-12-23');

  await startText();
  const matches = page.getByRole('region', {name:'기존 등록 확인'});
  await matches.getByRole('button', {name:/가상 체험단 수정/}).click();
  const [edit] = await Promise.all([
    page.waitForRequest(request => request.method() === 'PUT' && request.url().startsWith(base + '/api/campaigns/')),
    save.click(),
  ]);
  await saved.waitFor();
  assert.equal((await edit.allHeaders())[header], undefined);

  await startText();
  await page.getByRole('button', {name:'취소', exact:true}).click();
  assert.equal(await draftHeading.count(), 0);

  // The browser strips line breaks from text input defaults. The user leaves the name as displayed.
  draftResponse = {...fixture, name: {value:'가상\n체험단', evidence:'가상\n체험단'}};
  const image = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 100;
    return canvas.toDataURL().split(',')[1];
  });
  await page.getByRole('button', {name:/^(AI로 등록|스크린샷으로 등록)$/}).click();
  await page.getByLabel('사진 선택하고 분석', {exact:true}).setInputFiles({
    name:'fixture.png', mimeType:'image/png', buffer:Buffer.from(image, 'base64'),
  });
  await draftHeading.waitFor();
  assert.equal(await page.getByLabel('체험단 이름', {exact:true}).inputValue(), '가상체험단');
  const unchanged = await confirm();
  assert.equal((await unchanged.allHeaders())[header], mode === 'candidate' ? 'v1.KKKKA' : undefined);

  await page.getByRole('button', {name:'체험단 등록', exact:true}).click();
  await page.getByLabel('체험단 이름', {exact:true}).fill('수동 등록 합성');
  const manual = await confirm();
  assert.equal((await manual.allHeaders())[header], undefined);

  const csrf = await (await page.request.get(base + '/api/auth/csrf')).json();
  const headers = {
    [csrf.headerName]: csrf.token,
    'Idempotency-Key': firstHeaders['idempotency-key'],
    [header]: 'v1.KKRCF',
  };
  const payload = first.postDataJSON();
  const replay = await page.request.post(base + '/api/campaigns', {headers, data: payload});
  assert.equal(replay.status(), 201);
  const original = await (await first.response()).json();
  assert.equal((await replay.json()).id, original.id);
  const conflict = await page.request.post(base + '/api/campaigns', {
    headers, data: {...payload, name: '합성 충돌'},
  });
  assert.equal(conflict.status(), 409);
  const malformed = await page.request.post(base + '/api/campaigns', {
    headers: {...headers, 'Idempotency-Key': randomUUID(), [header]: 'invalid-fixture-label'},
    data: {...payload, name: '잘못된 계측 헤더의 합성 등록'},
  });
  assert.equal(malformed.status(), 201);

  const campaigns = await (await page.request.get(base + '/api/campaigns')).json();
  assert.equal(campaigns.length, 4);
  const samples = await collect();
  const fields = Object.entries(samples).filter(([metric]) => metric.startsWith('snapflow_extraction_confirmation_fields'));
  const fieldCount = fields.reduce((total, [, count]) => total + count, 0);
  if (mode === 'baseline') assert.deepEqual(samples, {});
  else {
    assert.equal(samples['snapflow_extraction_confirmations_total{result="changed"}'], 1);
    assert.equal(samples['snapflow_extraction_confirmations_total{result="unchanged"}'], 1);
    for (const [field, result] of [
      ['visit_date','cleared'], ['review_due_date','corrected'], ['reapply_date','filled'],
      ['reapply_date','absent'], ['visit_date','kept'], ['review_due_date','kept'],
    ]) {
      assert.equal(samples[`snapflow_extraction_confirmation_fields_total{field="${field}",result="${result}"}`], 1);
    }
    assert.equal(fieldCount, 10);
  }
  console.log(JSON.stringify({mode, viewport:390, created:campaigns.length, duplicateReplay: replay.status(),
    conflict:conflict.status(), malformedSaved:malformed.status(), registeredSeries:Object.keys(before).length,
    edited:samples['snapflow_extraction_confirmations_total{result="changed"}'] ?? 0,
    unedited:samples['snapflow_extraction_confirmations_total{result="unchanged"}'] ?? 0, fieldCount}));
} finally {
  if (browser) await browser.close();
  if (app.exitCode === null && app.signalCode === null) {
    const exited = new Promise(done => app.once('exit', done));
    app.kill();
    await exited;
  }
}
