import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const [oldPath, currentPath, mode] = process.argv.slice(2);
assert.ok(oldPath && currentPath && ['baseline', 'candidate'].includes(mode),
  'Usage: node scripts/benchmarks/campaign-version-rollout.mjs V11_JAR CURRENT_JAR baseline|candidate');
const previousJar = realpathSync(oldPath);
const currentJar = realpathSync(currentPath);
const run = 'snapflow-campaign-rollout-' + randomUUID().slice(0, 8);
const database = run + '-db';
const requester = run + '-http';
const applications = new Set();
const docker = args => execFileSync('docker', args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000,
}).trim();
const sql = query => docker(['exec', '-e', 'MYSQL_PWD=fixture-db', database, 'mysql',
  '--protocol=TCP', '-h127.0.0.1', '-ufixture', '-Ns', 'scheduler', '-e', query]);
const http = (url, init = {}) => JSON.parse(docker(['exec', requester, 'node', '-e', `
  const request = JSON.parse(process.argv[1]);
  fetch(request.url, { ...request.init, redirect: 'manual', signal: AbortSignal.timeout(8000) }).then(async response => {
    console.log(JSON.stringify({ status: response.status, cookies: response.headers.getSetCookie(),
      body: await response.text() }));
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
  `, JSON.stringify({ url, init })]));

async function until(probe, description) {
  let failure;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      if (await probe()) return;
    } catch (error) {
      failure = error;
    }
    await delay(500);
  }
  throw new Error(description, { cause: failure });
}

async function boot(jar) {
  const name = run + '-app-' + randomUUID().slice(0, 8);
  docker(['run', '-d', '--name', name, '--network', run,
    '--mount', 'type=bind,source=' + jar + ',target=/fixture.jar,readonly',
    'maven:3.9-eclipse-temurin-21', 'java', '-jar', '/fixture.jar',
    '--spring.config.location=classpath:/application.properties',
    '--spring.datasource.url=jdbc:mysql://db:3306/scheduler?allowPublicKeyRetrieval=true&sslMode=DISABLED',
    '--spring.datasource.username=fixture', '--spring.datasource.password=fixture-db',
    '--account.registration.enabled=true', '--server.servlet.session.cookie.secure=false',
    '--management.server.port=-1', '--app.reminders.scheduler-enabled=false',
    '--app.reminders.api-key=', '--app.extraction.api-key=', '--app.reminder-events.mode=off',
    '--management.tracing.enabled=false']);
  applications.add(name);
  const base = 'http://' + name + ':8080';
  try {
    await until(() => http(base + '/api/auth/options').status === 200, 'Spring did not accept HTTP');
  } catch (error) {
    throw new Error(docker(['logs', '--tail', '30', name]), { cause: error });
  }
  return { name, base };
}

function stop(name) {
  docker(['rm', '-f', name]);
  applications.delete(name);
}

function client(base, initialCookie = '') {
  const cookies = new Map();
  if (initialCookie) cookies.set('snapflow-remember', initialCookie);
  async function request(path, expected, init = {}) {
    const headers = new Headers(init.headers);
    if (cookies.size) headers.set('cookie', [...cookies].map(([name, value]) => name + '=' + value).join('; '));
    const response = http(base + path, { ...init, headers: Object.fromEntries(headers),
      body: init.body?.toString() });
    for (const setCookie of response.cookies) {
      const cookie = setCookie.split(';')[0];
      const delimiter = cookie.indexOf('=');
      cookies.set(cookie.slice(0, delimiter), cookie.slice(delimiter + 1));
    }
    assert.equal(response.status, expected, (init.method ?? 'GET') + ' ' + path);
    return response.body ? JSON.parse(response.body) : null;
  }

  async function write(path, expected, method, payload, form = false, headers = {}) {
    const csrf = await request('/api/auth/csrf', 200);
    return request(path, expected, {
      method,
      headers: { ...headers, [csrf.headerName]: csrf.token,
        'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      body: form ? new URLSearchParams(payload) : JSON.stringify(payload)
    });
  }

  return {
    request,
    write,
    remembered: () => {
      assert.ok(cookies.get('snapflow-remember'), 'login must persist a remembered device');
      return cookies.get('snapflow-remember');
    }
  };
}

const schemaVersion = () => Number(sql('SELECT MAX(CAST(version AS UNSIGNED)) FROM flyway_schema_history WHERE success=1'));
const campaignRow = id => sql('SELECT status, visit_date, version FROM campaign WHERE id=' + id).split('\t');
const pendingDates = id => sql('SELECT COUNT(*) FROM email_reminder WHERE campaign_id=' + id + ' AND kind="VISIT" AND state="PENDING"');
const auditCount = id => Number(sql('SELECT COUNT(*) FROM campaign_audit WHERE campaign_id=' + id));
const dateAfter = days => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);


const cases = [
  { name: 'online-overlap', restartCurrent: false },
  { name: 'after-rollback', restartCurrent: true }
];

docker(['network', 'create', run]);
let databaseStarted = false;
try {
  docker(['run', '-d', '--name', database, '--network', run, '--network-alias', 'db',
    '-e', 'MYSQL_ROOT_PASSWORD=fixture-root', '-e', 'MYSQL_DATABASE=scheduler',
    '-e', 'MYSQL_USER=fixture', '-e', 'MYSQL_PASSWORD=fixture-db', 'mysql:8.4.13']);
  databaseStarted = true;
  docker(['run', '-d', '--name', requester, '--network', run, 'node:24-bookworm-slim',
    'node', '-e', 'setInterval(() => {}, 60000)']);
  applications.add(requester);
  await until(() => sql('SELECT 1') === '1', 'MySQL did not accept the fixture account');

  let old = await boot(previousJar);
  assert.equal(schemaVersion(), 11);
  const oldClient = client(old.base);
  const account = { email: 'synthetic-rollout@example.test', password: 'fixture-rollout-password' };
  await oldClient.write('/api/auth/register', 201, 'POST', account);
  await oldClient.write('/api/auth/login', 204, 'POST', { ...account, 'remember-device': 'true' }, true);
  await oldClient.write('/api/campaigns/email-reminders', 200, 'PUT', { enabled: true });
  const originalDate = dateAfter(3);
  const changedDate = dateAfter(5);
  const fixtures = await Promise.all(cases.map(item => oldClient.write('/api/campaigns', 201, 'POST',
    { name: '합성 ' + item.name, status: 'SELECTED', visitDate: originalDate })));
  const remembered = oldClient.remembered();
  let current = await boot(currentJar);
  const latestSchema = schemaVersion();
  assert.ok(latestSchema >= 14);
  const results = [];
  let previousClient = oldClient;
  for (const [index, item] of cases.entries()) {
    const path = '/api/campaigns/' + fixtures[index].id;
    const currentRead = await client(current.base, remembered).request(path, 200);
    assert.equal(currentRead.status, 'SELECTED');
    assert.equal(currentRead.visitDate, originalDate);
    assert.equal(currentRead.version, 0);
    if (item.restartCurrent) {
      stop(old.name);
      stop(current.name);
      old = await boot(previousJar);
      assert.equal(schemaVersion(), latestSchema);
      previousClient = client(old.base, remembered);
    }
    await previousClient.write(path, 200, 'PUT', {
      name: currentRead.name, status: 'VISITED', visitDate: changedDate
    });
    const afterOld = campaignRow(currentRead.id);
    assert.deepEqual(afterOld.slice(0, 2), ['VISITED', changedDate]);
    assert.equal(pendingDates(currentRead.id), '0');
    const auditAfterOld = auditCount(currentRead.id);
    if (item.restartCurrent) {
      stop(old.name);
      current = await boot(currentJar);
      assert.equal(schemaVersion(), latestSchema);
    }
    const currentClient = client(current.base, remembered);
    const csrf = await currentClient.request('/api/auth/csrf', 200);
    const staleStatus = mode === 'baseline' ? 200 : 412;
    await currentClient.request(path, staleStatus, { method: 'PUT',
      headers: { [csrf.headerName]: csrf.token, 'content-type': 'application/json', 'if-match': '"' + (currentRead.editTag ?? currentRead.version) + '"' },
      body: JSON.stringify({ name: currentRead.name + ' 편집', status: currentRead.status, visitDate: currentRead.visitDate }) });
    const afterStale = campaignRow(currentRead.id);
    const pendingAfterStale = Number(pendingDates(currentRead.id));
    assert.deepEqual(afterStale.slice(0, 2), mode === 'baseline'
      ? ['SELECTED', originalDate] : ['VISITED', changedDate]);
    assert.equal(pendingAfterStale, mode === 'baseline' ? 1 : 0);
    const auditAfterStale = auditCount(currentRead.id) - auditAfterOld;
    assert.equal(auditAfterStale, mode === 'baseline' ? 1 : 0);
    if (mode === 'candidate') {
      const fresh = await currentClient.request(path, 200);
      assert.equal(fresh.version, currentRead.version);
      assert.ok(fresh.editTag && currentRead.editTag);
      assert.notEqual(fresh.editTag, currentRead.editTag);
      await currentClient.write(path, 200, 'PUT',
        { name: fresh.name + ' 다시 저장', status: fresh.status, visitDate: fresh.visitDate },
        false, { 'if-match': '"' + fresh.editTag + '"' });
      assert.deepEqual(campaignRow(currentRead.id), ['VISITED', changedDate, '1']);
      assert.equal(pendingDates(currentRead.id), '0');
    }
    results.push({ case: item.name, oldThenStale: staleStatus, versionAfterOld: Number(afterOld[2]),
      fieldsOverwritten: afterStale.slice(0, 2).filter((value, i) => value !== afterOld[i]).length,
      pendingAfterStale, auditAfterStale });
  }
  console.log(JSON.stringify({ mode, schemaVersions: [11, latestSchema], providerDisabled: true, results }));
} finally {
  try {
    for (const name of applications) stop(name);
  } finally {
    try {
      if (databaseStarted) docker(['rm', '-f', database]);
    } finally {
      docker(['network', 'rm', run]);
    }
  }
}
