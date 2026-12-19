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
    throw new Error('Guarded rollup comparison will be added after the baseline');
  }
}
