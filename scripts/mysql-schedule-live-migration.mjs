import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, readFile, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const jar = resolve(root, 'backend/target/backend-0.1.0-SNAPSHOT.jar');
const migrationDir = join(root, 'backend/src/main/resources/db/migration');
const migrationNames = (await readdir(migrationDir)).filter((name) => /^V[1-6]__/.test(name)).sort();
assert.equal(migrationNames.length, 6);
const migrations = await Promise.all(migrationNames.map((name) => readFile(join(migrationDir, name), 'utf8')));
const seed = await readFile(join(root, 'docs/measurements/evidence/mysql-schedule-fixture.sql'), 'utf8');
const image = 'mysql:8.4.13';
const container = 'snapflow-live-ddl-' + randomUUID().slice(0, 8);
const password = randomBytes(20).toString('hex');
const env = { ...process.env, MYSQL_ROOT_PASSWORD: password, MYSQL_PWD: password };
const java = process.env.JAVA_HOME
  ? join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  : 'java';
const modes = ['healthy', 'separate', 'combined', 'guarded'];
const orders = [modes, [...modes].reverse(), ['combined', 'guarded', 'healthy', 'separate']];
const rate = 50;
const baselineMs = 3000;
const testMs = 5500;
const holdMs = 2200;
const pollMs = 40;

const combined = `ALTER TABLE campaign
  ADD INDEX campaign_owner_visit_idx (owner_id, visit_date),
  ADD INDEX campaign_owner_review_due_idx (owner_id, review_due_date),
  ADD INDEX campaign_owner_reapply_idx (owner_id, reapply_date),
  ALGORITHM=INPLACE, LOCK=NONE;`;

function docker(args, input) {
  const result = spawnSync('docker', args, { env, input, encoding: 'utf8', timeout: 120000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Docker command failed.');
  return result.stdout.trim();
}

const mysql = ['exec', '-i', '-e', 'MYSQL_PWD', container, 'mysql',
  '--batch', '--raw', '--skip-column-names', '-uroot'];
const sql = (input) => docker(mysql, input);

function session() {
  const process = spawn('docker', [...mysql, '--unbuffered'], { env, windowsHide: true });
  let stdout = '';
  let stderr = '';
  let pending;
  process.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
    if (!pending) return;
    const boundary = stdout.indexOf('\n' + pending.marker + '\n');
    if (boundary === -1 && !stdout.startsWith(pending.marker + '\n')) return;
    const output = boundary < 0 ? '' : stdout.slice(0, boundary);
    stdout = stdout.slice((boundary < 0 ? 0 : boundary + 1) + pending.marker.length + 1);
    const { resolve } = pending;
    pending = undefined;
    resolve(output.trim());
  });
  process.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  process.on('error', (error) => pending?.reject(error));
  process.on('close', () => pending?.reject(new Error(stderr.trim() || 'MySQL session closed')));
  return {
    query(statement) {
      assert.ok(!pending, 'MySQL session is busy');
      assert.equal(process.exitCode, null, 'MySQL session has closed');
      const marker = 'benchmark_end_' + randomUUID();
      return new Promise((resolve, reject) => {
        pending = { marker, resolve, reject };
        process.stdin.write(statement + "\nSELECT '" + marker + "';\n");
      });
    },
    close() {
      process.stdin.end();
    },
  };
}

function startApp(url, user, secret) {
  const app = spawn(java, ['-jar', jar, '--server.address=127.0.0.1', '--server.port=0',
    '--spring.flyway.enabled=false', '--spring.datasource.hikari.maximum-pool-size=32',
    '--app.reminders.scheduler-enabled=false'], {
    cwd: root, windowsHide: true,
    env: { ...process.env, DB_URL: url, DB_USERNAME: user, DB_PASSWORD: secret,
      OPENAI_API_KEY: '', RESEND_API_KEY: '', SESSION_COOKIE_SECURE: 'false' },
  });
  let startup = '';
  const endpoint = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Spring Boot startup timed out: ' + startup)), 30000);
    app.once('error', (error) => { clearTimeout(timeout); reject(error); });
    app.once('exit', (code) => { clearTimeout(timeout); reject(new Error('Spring Boot exited ' + code + ': ' + startup)); });
    for (const stream of [app.stdout, app.stderr]) {
      stream.setEncoding('utf8').on('data', (chunk) => {
        startup = (startup + chunk).slice(-7000);
        const match = startup.match(/Tomcat started on port (\d+)/);
        if (match) {
          clearTimeout(timeout);
          resolve('http://127.0.0.1:' + match[1]);
        }
      });
    }
  });
  return {
    endpoint,
    async close() {
      if (app.exitCode !== null || app.signalCode !== null) return;
      const exit = once(app, 'exit');
      app.kill();
      await exit;
    },
  };
}

async function account(base, n) {
  const email = 'live-ddl-' + n + '@example.test';
  const secret = 'test-only-campaign-password';
  let cookie;
  let csrf;
  async function call(path, method = 'GET', body) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body) {
      headers['Content-Type'] = body instanceof URLSearchParams
        ? 'application/x-www-form-urlencoded' : 'application/json';
      if (csrf) headers[csrf.headerName] = csrf.token;
    }
    const response = await fetch(base + path, { method, headers,
      body: body instanceof URLSearchParams ? body : body ? JSON.stringify(body) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(20000) });
    const sessionId = response.headers.getSetCookie().find((item) => item.startsWith('JSESSIONID='));
    if (sessionId) cookie = sessionId.split(';')[0];
    return response;
  }
  csrf = await (await call('/api/auth/csrf')).json();
  assert.equal((await call('/api/auth/register', 'POST', { email, password: secret })).status, 201);
  assert.equal((await call('/api/auth/login', 'POST', new URLSearchParams({ email, password: secret }))).status, 204);
  csrf = await (await call('/api/auth/csrf')).json();
  const response = await call('/api/campaigns', 'POST', campaign(0));
  assert.equal(response.status, 201);
  return { call, id: (await response.json()).id };
}

function campaign(n) {
  const date = (month) => '2027-' + month + '-' + String(n % 27 + 1).padStart(2, '0');
  return { name: 'synthetic-request-' + n, status: 'APPLIED',
    visitDate: date('01'), reviewDueDate: date('02'), reapplyDate: date('03') };
}

async function traffic(clients, durationMs, start) {
  const requests = [];
  for (let i = 0; i < durationMs * rate / 1000; i++) {
    const scheduled = i * 1000 / rate;
    requests.push((async () => {
      const remaining = start + scheduled - performance.now();
      if (remaining > 0) await wait(remaining);
      const began = performance.now();
      const client = clients[Math.floor(i / 2) % clients.length];
      const method = i % 2 === 0 ? 'POST' : 'PUT';
      const path = method === 'POST' ? '/api/campaigns' : '/api/campaigns/' + client.id;
      const body = campaign(i + 1);
      try {
        const response = await client.call(path, method, body);
        const result = await response.json();
        const valid = response.status === (method === 'POST' ? 201 : 200)
          && result.name === body.name && result.reviewDueDate === body.reviewDueDate;
        return { method, status: response.status, valid, atMs: +(began - start).toFixed(2),
          elapsedMs: +(performance.now() - began).toFixed(2) };
      } catch (error) {
        return { method, valid: false, atMs: +(began - start).toFixed(2),
          elapsedMs: +(performance.now() - began).toFixed(2), error: error.message };
      }
    })());
  }
  return Promise.all(requests);
}

async function trial(port, round, mode) {
  const schema = 'lab_' + round + '_' + mode;
  const user = 'api_' + round + '_' + mode;
  sql(`CREATE DATABASE ${schema}; CREATE USER '${user}'@'%' IDENTIFIED BY '${password}';
    GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.* TO '${user}'@'%';
    USE ${schema}; ${migrations.slice(0, 5).join('\n')}\n${seed}`);
  assert.equal(sql(`SELECT COUNT(*) FROM ${schema}.campaign;`), '100000');
  const app = startApp(`jdbc:mysql://127.0.0.1:${port}/${schema}?allowPublicKeyRetrieval=true&sslMode=DISABLED`, user, password);
  const ddl = session();
  const observer = session();
  const holder = session();
  const gate = session();
  try {
    const base = await app.endpoint;
    const clients = [];
    for (let n = 0; n < 6; n++) clients.push(await account(base, n));
    const table = `OBJECT_SCHEMA='${schema}' AND OBJECT_NAME='campaign'`;
    await ddl.query(`USE ${schema};`);
    const ddlConnection = await ddl.query('SELECT CONNECTION_ID();');
    const holderConnection = await holder.query('SELECT CONNECTION_ID();');
    async function maxWaits() {
      const result = await observer.query(`SELECT
        COALESCE(MAX(CASE WHEN t.PROCESSLIST_ID=${ddlConnection} THEN h.TIMER_WAIT END),0)/1000000000,
        COALESCE(MAX(CASE WHEN t.PROCESSLIST_USER='${user}' THEN h.TIMER_WAIT END),0)/1000000000
        FROM performance_schema.events_waits_history_long h
        JOIN performance_schema.threads t ON t.THREAD_ID=h.THREAD_ID
        WHERE h.OBJECT_SCHEMA='${schema}' AND h.OBJECT_NAME='campaign'
          AND EVENT_NAME='wait/lock/metadata/sql/mdl';`);
      return result.split('\t').map(Number);
    }
    const warmup = await traffic(clients, 1500, performance.now());
    await observer.query('TRUNCATE TABLE performance_schema.events_waits_history_long;');
    const baseline = await traffic(clients, baselineMs, performance.now());
    const [, baselineApiMaxWaitMs] = await maxWaits();
    await observer.query('TRUNCATE TABLE performance_schema.events_waits_history_long;');
    const locks = [];
    let lockHold = Promise.resolve();
    if (mode !== 'healthy') {
      await holder.query(`USE ${schema}; START TRANSACTION; SELECT id FROM campaign WHERE id=1;`);
    }
    const started = performance.now();
    if (mode !== 'healthy') lockHold = wait(holdMs).then(() => holder.query('COMMIT;'));
    const loaded = traffic(clients, testMs, started);
    let sampling = true;
    const poll = (async () => {
      while (sampling) {
        const state = await observer.query(`SELECT t.PROCESSLIST_ID, l.OBJECT_INSTANCE_BEGIN,
          CASE WHEN t.PROCESSLIST_ID=${ddlConnection} THEN 'ddl' ELSE 'api' END
          FROM performance_schema.metadata_locks l
          JOIN performance_schema.threads t ON t.THREAD_ID=l.OWNER_THREAD_ID
          WHERE ${table} AND LOCK_STATUS='PENDING'
            AND (t.PROCESSLIST_ID=${ddlConnection} OR t.PROCESSLIST_USER='${user}');`);
        const tickets = state ? state.split('\n').map((row) => {
          const [connection, ticket, role] = row.split('\t');
          return { id: connection + ':' + ticket, role };
        }) : [];
        locks.push({ atMs: +(performance.now() - started).toFixed(2), tickets });
        await wait(pollMs);
      }
    })();
    let ddlElapsedMs;
    let ddlCompletedAtMs;
    let gateMs = 0;
    let requests;
    try {
      if (mode === 'guarded') {
        await ddl.query('SET SESSION lock_wait_timeout=2;');
        // Separate session: inspect idle transaction holders before enqueuing the DDL.
        for (;;) {
          const blockers = Number(await gate.query(`SELECT COUNT(*) FROM performance_schema.metadata_locks l
            JOIN performance_schema.threads t ON t.THREAD_ID=l.OWNER_THREAD_ID
            WHERE ${table} AND LOCK_STATUS='GRANTED' AND LOCK_DURATION='TRANSACTION'
            AND t.PROCESSLIST_COMMAND='Sleep';`));
          if (!blockers) break;
          assert.ok(performance.now() - started < 5000, 'DDL admission gate did not clear');
          await wait(pollMs);
        }
        gateMs = performance.now() - started;
      }
      const ddlStarted = performance.now();
      await ddl.query(['healthy', 'separate'].includes(mode) ? migrations[5] : combined);
      const applied = performance.now();
      ddlElapsedMs = applied - ddlStarted;
      ddlCompletedAtMs = applied - started;
      await lockHold;
      requests = await loaded;
    } finally {
      await lockHold;
      await loaded;
      sampling = false;
      await poll;
    }
    const [ddlMaxWaitMs, apiMaxWaitMs] = await maxWaits();
    const indexes = await observer.query(`SELECT INDEX_NAME, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX)
      FROM information_schema.statistics WHERE TABLE_SCHEMA='${schema}' AND TABLE_NAME='campaign'
        AND INDEX_NAME IN ('campaign_owner_visit_idx','campaign_owner_review_due_idx','campaign_owner_reapply_idx')
      GROUP BY INDEX_NAME ORDER BY INDEX_NAME;`);
    assert.equal(indexes, ['campaign_owner_reapply_idx\towner_id,reapply_date',
      'campaign_owner_review_due_idx\towner_id,review_due_date', 'campaign_owner_visit_idx\towner_id,visit_date'].join('\n'));
    assert.ok(ddlCompletedAtMs < testMs, 'The observation window ended before the migration completed');
    console.log(JSON.stringify({ type: 'trial', round, mode, ddlConnection, holderConnection,
      gateMs: +gateMs.toFixed(2), ddlElapsedMs: +ddlElapsedMs.toFixed(2),
      ddlCompletedAtMs: +ddlCompletedAtMs.toFixed(2), ddlMaxWaitMs, apiMaxWaitMs, baselineApiMaxWaitMs,
      warmupErrors: warmup.filter((item) => !item.valid).length,
      baseline, requests, locks }));
    assert.ok(baseline.every((item) => item.valid), 'Baseline API request failed');
  } finally {
    for (const connection of [ddl, observer, holder, gate]) connection.close();
    await app.close();
    sql(`DROP DATABASE ${schema}; DROP USER '${user}'@'%';`);
  }
}

await access(jar);
docker(['run', '-d', '--rm', '--name', container, '-e', 'MYSQL_ROOT_PASSWORD', '-p', '127.0.0.1::3306', image,
  '--innodb-buffer-pool-size=512M', '--performance-schema-events-waits-history-long-size=50000']);
try {
  let ready = false;
  for (let attempt = 0; attempt < 45; attempt++) {
    try {
      docker(['exec', '-e', 'MYSQL_PWD', container, 'mysql', '--protocol=TCP', '-h127.0.0.1', '-uroot', '-e', 'SELECT 1']);
      ready = true;
      break;
    } catch {
      await wait(1000);
    }
  }
  assert.ok(ready, 'MySQL did not start');
  sql(`UPDATE performance_schema.setup_instruments SET ENABLED='NO' WHERE NAME LIKE 'wait/%'
       AND NAME <> 'wait/lock/metadata/sql/mdl';
     UPDATE performance_schema.setup_instruments SET ENABLED='YES', TIMED='YES'
       WHERE NAME='wait/lock/metadata/sql/mdl';
     UPDATE performance_schema.setup_consumers SET ENABLED='YES'
       WHERE NAME IN ('events_waits_current','events_waits_history_long');`);
  const port = docker(['port', container, '3306/tcp']).split(':').at(-1);
  console.log(JSON.stringify({ type: 'conditions', mysql: sql('SELECT VERSION();'), orders,
    rate, baselineMs, testMs, holdMs, pollMs }));
  for (const [i, order] of orders.entries()) {
    for (const mode of order) await trial(port, i + 1, mode);
  }
} finally {
  docker(['stop', container]);
}
