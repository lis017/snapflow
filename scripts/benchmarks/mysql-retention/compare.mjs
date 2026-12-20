import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

const [phase, name, ...extra] = process.argv.slice(2);
assert.ok(['setup', 'baseline', 'guarded', 'stop'].includes(phase) &&
  /^snapflow-retention-[a-z0-9-]{1,35}$/.test(name ?? '') && extra.length === 0);
const label = 'snapflow.retention-fixture';

function docker(args, input = '') {
  return new Promise((resolve, reject) => {
    const process = spawn('docker', args, { windowsHide: true });
    const output = [];
    const errors = [];
    process.stdout.on('data', chunk => output.push(chunk));
    process.stderr.on('data', chunk => errors.push(chunk));
    process.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    process.once('error', reject);
    process.once('close', code => {
      if (code !== 0) reject(new Error(Buffer.concat(errors).toString().trim() || ('Docker exit ' + code)));
      else resolve(Buffer.concat(output).toString().trim());
    });
    process.stdin.end(input);
  });
}

async function assertFixture() {
  assert.equal(await docker(['inspect','--format','{{index .Config.Labels "' + label + '"}}:{{.HostConfig.NetworkMode}}',name]),
    'dedicated:none', 'Only the isolated retention fixture is supported');
}
const sql = source => docker(['exec','-i',name,'sh','-ec',
  'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --protocol=TCP -N -B retention_lab'], source);
const source = path => readFile(new URL(path, import.meta.url),'utf8');

async function snapshot() {
  const output = await sql('SELECT event_day, COUNT(*), MIN(event_no), MAX(event_no), SUM(event_no), SUM(outcome) '
    + 'FROM archive_event GROUP BY event_day ORDER BY event_day;');
  return output.split('\n').map(line => line.split('\t').map(Number));
}

function equivalent(a,b) {
  assert.deepEqual(a,b);
}
const expectedDay = day => [day,10_000_000,0,9_999_999,49_999_995_000_000,15_000_000];
const full = Array.from({ length: 10 },(_, i) => expectedDay(i));
const surviving = full.slice(1);
const redo = async () => Number((await sql("SHOW GLOBAL STATUS LIKE 'Innodb_os_log_written';")).split('\t')[1]);

async function waitForReader() {
  const deadline = Date.now() + 2500;
  do {
    const locks = await sql("SELECT COUNT(*) FROM performance_schema.metadata_locks WHERE OBJECT_SCHEMA=DATABASE() "
      + "AND OBJECT_NAME='archive_event' AND LOCK_TYPE='SHARED_READ' AND LOCK_STATUS='GRANTED';");
    if (Number(locks) > 0) return;
    await delay(75);
  } while (Date.now() < deadline);
  throw new Error('Fixture reader did not hold its metadata lock');
}

async function guarded() {
  const { expirePartition } = await import('./guard.mjs');
  if (await sql('SELECT COUNT(*) FROM archive_event PARTITION(p00);') === '0') await sql('CALL seed_day(0);');
  equivalent(await snapshot(),full);
  await sql(await source('./fence.sql'));
  await assert.rejects(expirePartition(sql,'p01',2), /not the oldest/);
  assert.equal(await sql('SELECT min_day FROM archive_retention_policy WHERE id=1;'), '0');

  const reader = sql('START TRANSACTION READ ONLY; SELECT event_no FROM archive_event WHERE event_day=9 AND event_no=0; '
    + 'DO SLEEP(4); COMMIT;');
  let blockedMs;
  await Promise.all([reader,(async () => {
    await waitForReader();
    const start = performance.now();
    await assert.rejects(expirePartition(sql,'p00',1), /ERROR 1205/);
    blockedMs = Math.round(performance.now()-start);
  })()]);
  assert.equal(await sql('SELECT COUNT(*) FROM archive_event PARTITION(p00);'),'10000000');
  assert.equal(await sql('SELECT COUNT(*) FROM archive_retained WHERE event_day=0;'),'0');
  await assert.rejects(sql('INSERT INTO archive_event VALUES(0,10000000,1);'), /outside retention/);
  await sql('START TRANSACTION; INSERT INTO archive_event VALUES(9,10000000,1); ROLLBACK;');
  console.log(JSON.stringify({mode:'mdl-timeout', timeoutSeconds:1, blockedMs, error:1205,
    expiredPhysicalRows:10_000_000, expiredVisibleRows:0, lateExpiredWriteBlocked:true, currentWriteAllowed:true}));

  const redoBefore = await redo();
  const result = await expirePartition(sql,'p00',1);
  const redoBytes = (await redo())-redoBefore;
  assert.equal(result.alreadyRemoved,false);
  equivalent(await snapshot(),surviving);
  assert.equal(await sql("SELECT COUNT(*) FROM information_schema.PARTITIONS WHERE TABLE_SCHEMA=DATABASE() "
    + "AND TABLE_NAME='archive_event' AND PARTITION_NAME='p00';"), '0');
  await assert.rejects(sql('INSERT INTO archive_event VALUES(0,10000000,1);'), /outside retention/);
  assert.deepEqual(await expirePartition(sql,'p00',1),{alreadyRemoved:true});
  console.log(JSON.stringify({mode:'drop-partition', startRows:100_000_000, removed:10_000_000, retained:90_000_000,
    mysqlMs:result.mysqlMs, redoBytes, survivorDayChecks:9, replayKeptNextPartition:true}));
}

if (phase === 'setup') {
  await docker(['run','--rm','--detach','--name',name,'--network','none','--label',label + '=dedicated',
    '--cpus','3','--memory','3g','-e','MYSQL_DATABASE=retention_lab','-e','MYSQL_ROOT_PASSWORD=lab-' + randomUUID(),
    'mysql:8.4.13','--skip-log-bin','--innodb-buffer-pool-size=1G','--innodb-redo-log-capacity=1G']);
  try {
    for (let tries = 0; ; tries++) {
      try { await sql('SELECT 1;'); break; }
      catch (error) { if (tries >= 75) throw error; await delay(800); }
    }
    const free = Number((await docker(['exec', name, 'df','-Pk','/var/lib/mysql'])).split('\n').at(-1).trim().split(/\s+/)[3]);
    assert.ok(free >= 16 * 1024 * 1024, 'Fixture requires 16GiB of available Docker storage');
    const start = performance.now();
    await sql(await source('./seed.sql'));
    equivalent(await snapshot(), full);
    console.log(JSON.stringify({ mode:'setup', rows:100_000_000, days:10,
      dockerFreeKiBBefore:free, verifiedLoadMs:Math.round(performance.now()-start) }));
  } catch (error) {
    await assertFixture();
    await docker(['stop','--time','10',name]);
    throw error;
  }
} else {
  await assertFixture();
  if (phase === 'stop') await docker(['stop','--time','10',name]);
  else if (phase === 'guarded') await guarded();
  else {
    equivalent(await snapshot(),full);
    const plan = await sql('EXPLAIN FORMAT=JSON DELETE FROM archive_event WHERE event_day<1;');
    console.log(JSON.stringify({ mode:'delete-plan', plan }));
    const redoBefore = await redo();
    const result = await sql('SET @begin=CURRENT_TIMESTAMP(6); START TRANSACTION; DELETE FROM archive_event WHERE event_day<1; '
      + 'SET @removed=ROW_COUNT(); COMMIT; SELECT @removed,TIMESTAMPDIFF(MICROSECOND,@begin,CURRENT_TIMESTAMP(6));');
    const [removed, microseconds] = result.split('\t').map(Number);
    const redoBytes = (await redo()) - redoBefore;
    assert.equal(removed,10_000_000);
    equivalent(await snapshot(),surviving);
    console.log(JSON.stringify({mode:'delete', startRows:100_000_000, removed, retained:90_000_000,
      mysqlMs:microseconds/1000, redoBytes, survivorDayChecks:9}));
  }
}
