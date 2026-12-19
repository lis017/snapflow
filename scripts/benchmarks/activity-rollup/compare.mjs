import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

const [phase, name, ...extra] = process.argv.slice(2);
assert.ok(['setup', 'baseline', 'guarded', 'stop'].includes(phase) &&
  /^snapflow-rollup-[a-z0-9-]{1,45}$/.test(name ?? '') && !extra.length);
const mysql = 'mysql:8.4.13';
const label = 'snapflow.activity-rollup';
const rawQuery = 'SELECT hour_bucket,outcome,COUNT(*) FROM activity_event WHERE hour_bucket<720 GROUP BY hour_bucket,outcome ORDER BY hour_bucket,outcome';
const rollupQuery = 'SELECT hour_bucket,outcome,event_count FROM activity_hour WHERE hour_bucket<720 ORDER BY hour_bucket,outcome';
const repeat = 3;
const clients = 4;

function docker(args, input = '') {
  return new Promise((ok, fail) => {
    const child = spawn('docker', args, { windowsHide: true });
    const output = [];
    const errors = [];
    child.stdout.on('data', b => output.push(b));
    child.stderr.on('data', b => errors.push(b));
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') fail(error); });
    child.once('error', fail);
    child.once('close', code => {
      const data = Buffer.concat(output).toString().trim();
      if (code === 0) ok(data);
      else fail(new Error(Buffer.concat(errors).toString().trim() || ('docker exit ' + code)));
    });
    child.stdin.end(input);
  });
}

async function inspect() {
  const actual = await docker(['inspect', '--format', '{{index .Config.Labels "' + label + '"}}', name]);
  assert.equal(actual, 'fixture-only', 'Only a dedicated analytics fixture may be accessed');
}

function sql(command) {
  return docker(['exec', '-i', name, 'sh', '-ec',
    'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --protocol=TCP -uroot --batch --skip-column-names activity_lab'], command);
}

function digest(result) {
  return createHash('sha256').update(result).digest('hex');
}

async function verifyFixture() {
  assert.equal(await sql('SELECT COUNT(*) FROM activity_event;'), '10000000');
  assert.equal(await sql('SELECT COUNT(*) FROM activity_import;'), '100');
}

async function measure(query, mode, expected) {
  const plan = await sql('EXPLAIN ANALYZE ' + query + ';');
  console.log(JSON.stringify({ mode, plan }));
  const oracle = expected ?? await sql(query + ';');
  assert.equal(oracle.split('\n').length, 2880);
  for (let round = 1; round <= repeat; round++) {
    const observations = await Promise.all(Array.from({ length: clients }, async () => {
      const out = await sql('SET @measure_start=CURRENT_TIMESTAMP(6);\n' + query +
        ';\nSELECT TIMESTAMPDIFF(MICROSECOND,@measure_start,CURRENT_TIMESTAMP(6));');
      const split = out.lastIndexOf('\n');
      assert.equal(out.slice(0, split), oracle);
      return Number(out.slice(split + 1)) / 1000;
    }));
    observations.sort((a, b) => a - b);
    console.log(JSON.stringify({ mode, round, concurrentClients: clients, rows: 10_000_000, valid: observations.length,
      p95MysqlMs: observations.at(-1), mysqlMs: observations, resultDigest: digest(oracle) }));
  }
  return oracle;
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await predicate()) return;
    await delay(80);
  } while (Date.now() < deadline);
  throw new Error('Expected InnoDB lock activity was not observed');
}

async function verifyReplayAndRollback() {
  await sql("START TRANSACTION; INSERT INTO activity_import(id) VALUES (102); "
    + "INSERT INTO activity_event VALUES (102,1,3,2),(102,2,4,2); COMMIT;");
  const holder = sql("START TRANSACTION; SELECT id FROM activity_import WHERE id=102 FOR UPDATE; DO SLEEP(3); COMMIT;");
  const pendingWaits = () => sql("SELECT COUNT(DISTINCT REQUESTING_ENGINE_TRANSACTION_ID) FROM performance_schema.data_lock_waits;");
  await Promise.all([holder, (async () => {
    await waitFor(async () => Number(await sql("SELECT COUNT(*) FROM performance_schema.data_locks "
      + "WHERE OBJECT_SCHEMA='activity_lab' AND OBJECT_NAME='activity_import' AND LOCK_TYPE='RECORD' AND LOCK_MODE LIKE 'X%';")) > 0, 2000);
    await Promise.all([sql('CALL apply_activity_batch(102);'), sql('CALL apply_activity_batch(102);'),
      waitFor(async () => Number(await pendingWaits()) === 2, 2200)]);
  })()]);
  assert.equal(await sql('SELECT SUM(event_count) FROM activity_hour;'), '10000002');

  await sql("START TRANSACTION; INSERT INTO activity_import(id) VALUES (101); "
    + "INSERT INTO activity_event VALUES (101,1,3,2),(101,2,5,0),(101,3,6,1); COMMIT;");
  assert.equal(await sql('SELECT applied_batches,pending_batches FROM activity_rollup_progress;'), '101\t1');
  await sql("CREATE TRIGGER lab_reject_ack BEFORE UPDATE ON activity_import FOR EACH ROW "
    + "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic checkpoint failure';");
  try {
    await assert.rejects(sql('CALL apply_activity_batch(101);'), /synthetic checkpoint failure/);
    assert.equal(await sql('SELECT SUM(event_count) FROM activity_hour;'), '10000002');
    assert.equal(await sql('SELECT applied_batches,pending_batches FROM activity_rollup_progress;'), '101\t1');
  } finally {
    await sql('DROP TRIGGER lab_reject_ack;');
  }
  await sql('CALL apply_activity_batch(101); CALL apply_activity_batch(101);');
  assert.equal(await sql('SELECT SUM(event_count) FROM activity_hour;'), '10000005');
  assert.equal(await sql('SELECT applied_batches,pending_batches FROM activity_rollup_progress;'), '102\t0');
  const after = await sql(rollupQuery + ';');
  assert.equal(after, await sql(rawQuery + ';'));
  console.log(JSON.stringify({ mode: 'recovery', concurrentSameBatchCalls: 2, observedLockWaiters: 2,
    repeatedRowsApplied: 2, failedBatchRowsApplied: 0, lateLowerIdRowsAppliedAfterRetry: 3,
    pendingAfterRetry: 0, totalRows: 10_000_005, bucketsMatching: after.split('\n').length }));
}

if (phase === 'setup') {
  await docker(['run','--rm','-d','--name',name,'--label',label + '=fixture-only','--network','none',
    '--cpus','2','--memory','1536m','-e','MYSQL_DATABASE=activity_lab','-e','MYSQL_ROOT_PASSWORD=fixture-' + randomUUID(),
    mysql,'--innodb-buffer-pool-size=384M','--skip-log-bin']);
  try {
    const until = Date.now() + 80_000;
    while (true) {
      try { await sql('SELECT 1;'); break; }
      catch (e) { if (Date.now() >= until) throw e; await delay(800); }
    }
    const seedStart = performance.now();
    await sql(await readFile(new URL('./schema-and-seed.sql',import.meta.url), 'utf8'));
    await verifyFixture();
    console.log(JSON.stringify({ mode:'setup', rows:10_000_000, committedBatches:100, seedMs:Math.round(performance.now() - seedStart) }));
  } catch (failure) {
    await inspect();
    await docker(['stop','--time','5',name]);
    throw failure;
  }
} else {
  await inspect();
  if (phase === 'stop') await docker(['stop', '--time', '5', name]);
  else if (phase === 'baseline') {
    await verifyFixture();
    await measure(rawQuery, 'direct');
  } else {
    await verifyFixture();
    const oracle = await sql(rawQuery + ';');
    await sql(await readFile(new URL('./hourly-rollup.sql', import.meta.url), 'utf8'));
    const buildStart = performance.now();
    await sql(Array.from({ length: 100 }, (_, i) => 'CALL apply_activity_batch(' + (i + 1) + ');').join('\n'));
    assert.equal(await sql('SELECT applied_batches,pending_batches FROM activity_rollup_progress;'), '100\t0');
    console.log(JSON.stringify({ mode: 'build', appliedBatches: 100, buildMs: Math.round(performance.now() - buildStart) }));
    await measure(rollupQuery, 'rollup', oracle);
    await verifyReplayAndRollback();
  }
}
