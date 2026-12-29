import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, unlink, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { finished } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';
import { verifyRegistration } from './registration-acceptance.mjs';

const [mode, ...extra] = process.argv.slice(2);
const windows = process.platform === 'win32';
const { BROWSER_EXECUTABLE, JAVA_HOME } = process.env;
if (extra.length || !['serve', 'smoke'].includes(mode)) {
  throw new Error('Usage: node frontend/scripts/browser-workspace.mjs serve|smoke');
}
if (windows && !JAVA_HOME) throw new Error('Set JAVA_HOME to JDK 21 before launching the workspace.');

const frontend = fileURLToPath(new URL('../', import.meta.url));
const backend = fileURLToPath(new URL('../../backend/', import.meta.url));
const artifacts = join(backend, 'target', 'browser-workspace');
const java = JAVA_HOME ? join(JAVA_HOME, 'bin', windows ? 'java.exe' : 'java') : 'java';
await mkdir(artifacts, { recursive: true });
const run = await mkdtemp(join(artifacts, 'run-'));
const site = join(run, 'site');
console.log('BROWSER_WORKSPACE_ARTIFACTS ' + run);

let phase = 'build';
let baseURL;
let browser;
let page;
let app;
let exited;
let output;
let failure;
let interrupted;
let jar;
const signals = { SIGINT: 130, SIGTERM: 143 };
function stop(signal) {
  interrupted = signal;
  app?.kill();
}
for (const signal of Object.keys(signals)) process.on(signal, stop);
const closeInput = () => stop('stdin-closed');
if (mode === 'serve' && !process.stdin.isTTY) {
  process.stdin.once('end', closeInput);
  process.stdin.resume();
}

try {
  const mavenArgs = ['-B', '--no-transfer-progress', '-Pbrowser-workspace', '-DskipTests', 'package'];
  const packaged = spawnSync(windows ? 'cmd.exe' : 'sh',
    windows ? ['/d', '/c', 'mvnw.cmd', ...mavenArgs] : ['./mvnw', ...mavenArgs],
    { cwd: backend, stdio: 'inherit' });
  if (packaged.error) throw packaged.error;
  if (packaged.status !== 0) throw new Error('Browser workspace Maven build failed.');
  jar = join(run, 'app.jar');
  await copyFile(join(artifacts, 'browser-workspace.jar'), jar);
  await build({
    root: frontend,
    envDir: false,
    define: { 'import.meta.env.VITE_SENTRY_DSN': 'undefined' },
    build: { outDir: site, emptyOutDir: false },
  });
  if (interrupted) throw new Error('Workspace interrupted during build.');

  phase = 'startup';
  // Java inherits only OS settings. Application config comes from the packaged defaults
  // and these arguments, independently of any DB, provider or Spring settings in the shell.
  const runtimeEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => /^(PATH|SystemRoot|windir|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i.test(key)));
  const staticLocation = relative(backend, site).split(sep).join('/');
  app = spawn(java, [
    '-jar', jar,
    '--spring.config.location=classpath:/application.properties',
    '--server.address=127.0.0.1',
    '--server.port=0',
    '--spring.datasource.url=jdbc:h2:mem:browser-workspace;MODE=MySQL;DB_CLOSE_DELAY=-1',
    '--spring.datasource.username=sa',
    '--spring.web.resources.static-locations=file:' + staticLocation + '/',
    '--app.reminders.scheduler-enabled=false',
  ], { cwd: backend, env: runtimeEnv, windowsHide: true });
  exited = new Promise(resolve => {
    app.once('error', resolve);
    app.once('close', (code, signal) => resolve(new Error('Server stopped (' + (signal ?? code) + ').')));
  });
  output = createWriteStream(join(run, 'server.log'));
  const logClosed = finished(output);
  logClosed.catch(() => app.kill());
  app.stdout.pipe(output, { end: false });
  app.stderr.pipe(output, { end: false });
  let startupTimer;
  let startupOutput = '';
  try {
    const url = new Promise((resolve, reject) => {
      startupTimer = setTimeout(() => reject(new Error('Server startup timed out.')), 30_000);
      app.stdout.on('data', function detectPort(chunk) {
        startupOutput = (startupOutput + chunk).slice(-8192);
        const port = /Tomcat started on port (\d+)/.exec(startupOutput)?.[1];
        if (port) {
          app.stdout.off('data', detectPort);
          resolve('http://127.0.0.1:' + port);
        }
      });
    });
    baseURL = await Promise.race([url, exited.then(error => { throw error; })]);
    const ready = await fetch(baseURL + '/api/auth/csrf', { signal: AbortSignal.timeout(7000) });
    assert.equal(ready.status, 200, 'Local server must answer the CSRF readiness request.');
    await ready.body?.cancel();
  } finally {
    clearTimeout(startupTimer);
  }
  console.log('BROWSER_WORKSPACE_URL ' + baseURL);

  if (mode === 'serve') {
    const stopped = await exited;
    if (!interrupted) throw stopped;
  } else {
    phase = 'account';
    browser = await chromium.launch({ executablePath: BROWSER_EXECUTABLE, timeout: 15_000 });
    page = await browser.newPage({
      baseURL, viewport: { width: 390, height: 844 }, timezoneId: 'Asia/Seoul',
      serviceWorkers: 'block',
    });
    page.setDefaultTimeout(7000);
    await page.route('**/*', route => new URL(route.request().url()).origin === baseURL
      ? route.continue() : route.abort());
    const email = 'workspace@example.test';
    const password = randomUUID();
    await page.goto('/', { timeout: 10_000 });
    await page.getByRole('button', { name: '새 계정 만들기', exact: true }).click();
    await page.getByLabel('이메일', { exact: true }).fill(email);
    await page.getByLabel('비밀번호', { exact: true }).fill(password);
    await page.getByRole('button', { name: '가입하고 시작하기', exact: true }).click();
    await page.getByRole('button', { name: '내 체험단', exact: true }).waitFor();
    console.log('PASS 독립 DB에서 합성 계정 가입');

    phase = 'registration';
    const month = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit',
    }).format(new Date());
    const saved = await verifyRegistration(page, month, { ticket: null, screenshot: null });

    phase = 'logout';
    const loginHeading = page.getByRole('heading', { name: '로그인', exact: true });
    await page.getByRole('button', { name: '로그아웃', exact: true }).click();
    await loginHeading.waitFor();
    const signedOut = await page.request.get('/api/auth/me');
    assert.equal(signedOut.status(), 401, '로그아웃 후 서버 세션 확인은 HTTP 401이어야 함');
    await page.reload({ timeout: 10_000 });
    await loginHeading.waitFor();
    console.log('PASS 로그아웃: 서버 세션 확인 HTTP 401, 새로고침 뒤 로그인 화면 유지');

    phase = 'sign-in-again';
    await page.getByLabel('이메일', { exact: true }).fill(email);
    await page.getByLabel('비밀번호', { exact: true }).fill(password);
    await page.getByRole('button', { name: '로그인', exact: true }).click();
    await page.getByRole('button', { name: '월간 일정', exact: true }).click();
    const event = page.getByRole('listitem').filter({ hasText: saved.name });
    await event.waitFor();
    assert.equal(await event.count(), 1, '다시 로그인한 계정에 저장한 일정이 한 건 표시되어야 함');
    assert.equal(await event.locator('time').getAttribute('datetime'), saved.date,
      '다시 로그인한 뒤 수정한 방문일이 유지되어야 함');
    console.log('PASS 재로그인: 저장한 월간 일정 1건과 수정한 방문일 확인');
    phase = 'personal-blog-draft';
    const draftCheck = spawn(process.execPath, [
      fileURLToPath(new URL('./blog-draft-acceptance.mjs', import.meta.url)), baseURL, '--personal-only',
    ], { stdio: 'inherit', windowsHide: true });
    assert.deepEqual(await once(draftCheck, 'exit'), [0, null], 'Personal AI draft browser acceptance failed');
    console.log('Browser workspace smoke passed.');
  }
} catch (error) {
  failure = error.message;
} finally {
  if (page && failure) {
    await Promise.allSettled([
      page.screenshot({ path: join(run, 'failure.png'), timeout: 3000 }),
      page.locator('body').ariaSnapshot({ timeout: 3000 }).then(snapshot =>
        writeFile(join(run, 'failure.aria.txt'), snapshot + '\n')),
    ]);
  }
  try {
    await browser?.close();
  } finally {
    if (app && app.exitCode === null && app.signalCode === null && app.pid) {
      app.kill();
      const timeout = setTimeout(() => app.kill('SIGKILL'), 2000);
      await exited;
      clearTimeout(timeout);
    }
    if (output) {
      output.end();
      await finished(output);
    }
    if (jar) {
      await unlink(jar).catch(error => {
        if (error.code !== 'ENOENT') failure ??= error.message;
      });
    }
    for (const signal of Object.keys(signals)) process.off(signal, stop);
    process.stdin.off('end', closeInput);
    if (mode === 'serve' && !process.stdin.isTTY) process.stdin.pause();
  }
}

const status = interrupted === 'stdin-closed' ? 'stopped' : interrupted ? 'interrupted' : failure ? 'failed' : 'passed';
const report = { mode, status, phase, baseURL, failure };
await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2) + '\n');
console.log('BROWSER_WORKSPACE_RESULT ' + JSON.stringify(report));
process.exitCode = signals[interrupted] ?? (failure ? 1 : 0);
