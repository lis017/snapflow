import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [previousJar, currentJar] = process.argv.slice(2);
assert.ok(previousJar && currentJar, 'Usage: node scripts/benchmarks/reminder-version-rollout.mjs V13_JAR V14_JAR');

const javaSettings = spawnSync('java', ['-XshowSettings:properties', '-version'], { encoding: 'utf8' });
assert.equal(javaSettings.status, 0, 'A JDK must be available on PATH');
const javaHome = /^\s*java\.home\s*=\s*(.+)$/m.exec(javaSettings.stderr)?.[1].trim();
assert.ok(javaHome, 'Could not resolve the JDK installation');
// Start the real executable so stopping the child also stops Spring on Windows.
const jdkTool = name => join(javaHome, 'bin', process.platform === 'win32' ? name + '.exe' : name);
const migration = 'BOOT-INF/classes/db/migration/V14__reminder_delivery_claim.sql';
const jarEntries = jar => execFileSync(jdkTool('jar'), ['tf', jar], { encoding: 'utf8' }).split(/\r?\n/);
assert.ok(!jarEntries(previousJar).includes(migration), 'The previous JAR must predate V14');
assert.ok(jarEntries(currentJar).includes(migration), 'The current JAR must include V14');

const database = 'snapflow-reminder-rollout-' + randomUUID().slice(0, 8);
const docker = (args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45_000 }).trim();
const sql = (query) => docker(['exec', '-e', 'MYSQL_PWD=fixture-db', database, 'mysql',
  '--protocol=TCP', '-h127.0.0.1', '-ufixture', '-Ns', 'scheduler', '-e', query]);
const processes = [];
let owned = false;

async function until(probe, description) {
  let failure;
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const result = await probe();
      if (result) return result;
    } catch (error) {
      failure = error;
    }
    await delay(500);
  }
  throw new Error(description, { cause: failure });
}

async function boot(jar, dbPort) {
  const process = spawn(jdkTool('java'), ['-Djava.net.preferIPv4Stack=true', '-jar', jar,
    '--server.address=127.0.0.1', '--server.port=0', '--spring.profiles.active=default',
    '--spring.config.location=classpath:/application.properties',
    '--spring.datasource.url=jdbc:mysql://127.0.0.1:' + dbPort + '/scheduler?allowPublicKeyRetrieval=true&sslMode=DISABLED',
    '--spring.datasource.username=fixture', '--spring.datasource.password=fixture-db',
    '--account.registration.enabled=true', '--server.servlet.session.cookie.secure=false', '--management.server.port=-1',
    '--app.reminders.scheduler-enabled=false', '--app.reminders.api-key=', '--app.extraction.api-key=',
    '--app.reminder-events.mode=off', '--management.tracing.enabled=false'], { windowsHide: true });
  processes.push(process);
  let output = '';
  let startError;
  process.on('error', error => { startError = error; });
  for (const stream of [process.stdout, process.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', text => { output = (output + text).slice(-10_000); });
  }
  try {
    const port = await until(() => {
      if (startError || process.exitCode !== null) return -1;
      return /Tomcat started on port (\d+)/.exec(output)?.[1];
    }, 'Spring did not report its HTTP port');
    assert.notEqual(port, -1, output);
    const base = 'http://127.0.0.1:' + port;
    await until(async () => (await fetch(base + '/api/auth/options', { signal: AbortSignal.timeout(2_000) })).ok, 'Spring did not accept HTTP');
    return { process, base };
  } catch (error) {
    throw new Error(output, { cause: startError ?? error });
  }
}

async function stop(process) {
  if (process.exitCode !== null || process.signalCode !== null || !process.pid) return;
  const exited = once(process, 'exit', { signal: AbortSignal.timeout(10_000) });
  process.kill('SIGKILL');
  await exited;
}

function client(base, initialCookie = '') {
  const cookies = new Map();
  if (initialCookie) cookies.set('snapflow-remember', initialCookie);
  async function request(path, expected, init = {}) {
    const headers = new Headers(init.headers);
    if (cookies.size) headers.set('cookie', [...cookies].map(([name, value]) => name + '=' + value).join('; '));
    const response = await fetch(base + path, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(8_000) });
    for (const setCookie of response.headers.getSetCookie()) {
      const cookie = setCookie.split(';')[0];
      const delimiter = cookie.indexOf('=');
      cookies.set(cookie.slice(0, delimiter), cookie.slice(delimiter + 1));
    }
    assert.equal(response.status, expected, (init.method ?? 'GET') + ' ' + path);
    const body = await response.text();
    return body ? JSON.parse(body) : null;
  }

  async function write(path, expected, method, payload, form = false) {
    const csrf = await request('/api/auth/csrf', 200);
    return request(path, expected, {
      method,
      headers: { [csrf.headerName]: csrf.token, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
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
const claims = id => sql('SELECT id, state, delivery_key, delivery_claim_token, delivery_claim_until, next_attempt_at '
  + 'FROM email_reminder WHERE kind = "VISIT" AND campaign_id = ' + id).split('\t');

try {
  docker(['run', '-d', '--name', database, '-p', '127.0.0.1::3306',
    '-e', 'MYSQL_ROOT_PASSWORD=fixture-root', '-e', 'MYSQL_DATABASE=scheduler',
    '-e', 'MYSQL_USER=fixture', '-e', 'MYSQL_PASSWORD=fixture-db', 'mysql:8.4.13']);
  owned = true;
  await until(() => sql('SELECT 1') === '1', 'MySQL did not accept the fixture account');
  const dbPort = docker(['port', database, '3306/tcp']).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  assert.ok(dbPort, 'Expected a loopback-only test database');

  const old = await boot(previousJar, dbPort);
  assert.equal(schemaVersion(), 13);
  const oldClient = client(old.base);
  const account = { email: 'synthetic-rollout@example.test', password: 'fixture-rollout-password' };
  await oldClient.write('/api/auth/register', 201, 'POST', account);
  await oldClient.write('/api/auth/login', 204, 'POST', { ...account, 'remember-device': 'true' }, true);
  await oldClient.write('/api/campaigns/email-reminders', 200, 'PUT', { enabled: true });
  const date = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  const campaign = await oldClient.write('/api/campaigns', 201, 'POST',
    { name: '합성 롤백 일정', status: 'SELECTED', visitDate: date });
  assert.ok(Number.isSafeInteger(campaign.id));
  const campaignPath = '/api/campaigns/' + campaign.id;
  const diagnosisPath = campaignPath + '/reminder-diagnosis/VISIT';
  const original = await oldClient.request(campaignPath, 200);
  assert.equal((await oldClient.request(diagnosisPath, 200)).finding, 'SCHEDULED');
  const originalReminder = sql('SELECT id, delivery_key FROM email_reminder WHERE kind="VISIT" AND campaign_id=' + campaign.id).split('\t');
  assert.equal(originalReminder.length, 2);
  const remembered = oldClient.remembered();

  const current = await boot(currentJar, dbPort);
  assert.equal(schemaVersion(), 14);
  assert.equal(sql('SELECT COUNT(*) FROM flyway_schema_history WHERE version="14" AND success=1'), '1');
  assert.equal(sql('SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() '
    + 'AND table_name="email_reminder" AND column_name IN ("delivery_claim_token","delivery_claim_until") AND is_nullable="YES"'), '2');
  const currentClient = client(current.base, remembered);
  await client(current.base).request(campaignPath, 401);
  assert.deepEqual(await currentClient.request(campaignPath, 200), original);

  const now = Math.floor(Date.now() / 1000);
  const untilEpoch = now + 90;
  const token = randomUUID();
  // Seed the committed claim shape without calling the mail provider.
  sql('UPDATE email_reminder SET scheduled_at=' + (now - 1) + ', delivery_claim_token="' + token + '", '
    + 'delivery_claim_until=' + untilEpoch + ', next_attempt_at=' + untilEpoch + ' WHERE id=' + Number(originalReminder[0]));
  const holding = [originalReminder[0], 'PENDING', originalReminder[1], token, String(untilEpoch), String(untilEpoch)];
  assert.deepEqual(claims(campaign.id), holding);
  assert.equal((await currentClient.request(diagnosisPath, 200)).finding, 'DELIVERY_CLAIMED');
  assert.equal((await oldClient.request(diagnosisPath, 200)).finding, 'SCHEDULED');
  await oldClient.write('/api/campaigns/email-reminders', 200, 'PUT', { enabled: false });
  assert.deepEqual(claims(campaign.id), holding.with(1, 'CANCELLED'));
  assert.equal((await currentClient.request(diagnosisPath, 200)).finding, 'PREFERENCE_OFF');
  await oldClient.write('/api/campaigns/email-reminders', 200, 'PUT', { enabled: true });
  assert.deepEqual(claims(campaign.id), holding);
  assert.equal((await currentClient.request(diagnosisPath, 200)).finding, 'DELIVERY_CLAIMED');

  await stop(old.process);
  await stop(current.process);
  const restored = await boot(previousJar, dbPort);
  const restoredClient = client(restored.base, remembered);
  await client(restored.base).request(campaignPath, 401);
  assert.equal(schemaVersion(), 14);
  assert.deepEqual(await restoredClient.request(campaignPath, 200), original);
  assert.deepEqual(claims(campaign.id), holding);
  await restoredClient.write(campaignPath, 200, 'PUT',
    { name: original.name, status: 'VISITED', visitDate: date });
  const updated = await restoredClient.request(campaignPath, 200);
  assert.equal(updated.status, 'VISITED');
  assert.deepEqual(claims(campaign.id), holding.with(1, 'CANCELLED'));

  await stop(restored.process);
  const restarted = await boot(currentJar, dbPort);
  const restartedClient = client(restarted.base, remembered);
  assert.equal(schemaVersion(), 14);
  assert.deepEqual(await restartedClient.request(campaignPath, 200), updated);
  assert.equal((await restartedClient.request(diagnosisPath, 200)).finding, 'ALREADY_COMPLETED');
  assert.deepEqual(claims(campaign.id), holding.with(1, 'CANCELLED'));

  console.log(JSON.stringify({
    schemaDuringBoots: [13, 14, 14, 14],
    authenticatedReadsAcrossSwitches: 3,
    noCookieControlsRejected: 2,
    oldOptOutObservedByCurrent: true,
    sameReminderAndKeyAfterReenable: true,
    completionSurvivesReturnToCurrent: true,
    oldDiagnosisDuringClaim: 'SCHEDULED',
    currentDiagnosisDuringClaim: 'DELIVERY_CLAIMED',
    providerDisabled: true
  }));
} finally {
  try {
    await Promise.all(processes.map(stop));
  } finally {
    if (owned) docker(['rm', '-f', database]);
  }
}
