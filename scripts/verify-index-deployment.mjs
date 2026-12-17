import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const [image = 'snapflow-index-gate:local'] = process.argv.slice(2);
const context = execFileSync('kubectl', ['config', 'current-context'], { encoding: 'utf8' }).trim();
assert.match(context, /^kind-/, 'Use a disposable kind context');
const namespace = 'index-gate-' + randomUUID().slice(0, 8);
const password = randomBytes(16).toString('hex');
const migrationPassword = randomBytes(16).toString('hex');
const temp = await mkdtemp(join(tmpdir(), 'snapflow-index-test-'));
const baseArgs = ['--context', context, '-n', namespace];

function kube(args, input) {
  return execFileSync('kubectl', [...baseArgs, ...args], {
    encoding: 'utf8', input, timeout: 150000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

const mysqlArgs = ['exec', '-i', 'deployment/mysql', '--', 'sh', '-c',
  'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --batch --raw --skip-column-names --unbuffered -uroot snapflow'];
const sql = (input) => kube(mysqlArgs, input);

async function until(check, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = check();
    if (result) return result;
    await wait(150);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for test condition');
}

function command(bin, args, options = {}) {
  const child = spawn(bin, args, { windowsHide: true, ...options });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const done = once(child, 'close').then(([code]) => ({ code, output }));
  return { child, done, output: () => output };
}

async function holder(table, active) {
  const mysql = command('kubectl', [...baseArgs, ...mysqlArgs]);
  mysql.child.stdin.write(`SELECT CONCAT('holder:', CONNECTION_ID()); START TRANSACTION;
    SELECT id FROM ${table} LIMIT 1; SELECT 'holder-ready';\n`);
  await until(() => mysql.output().includes('holder-ready'), 10000);
  const id = mysql.output().match(/holder:(\d+)/)?.[1];
  assert.ok(id);
  if (active) {
    mysql.child.stdin.write('DO SLEEP(30);\n');
    await until(() => sql(`SELECT COUNT(*) FROM information_schema.PROCESSLIST
      WHERE ID=${id} AND COMMAND='Query' AND INFO LIKE 'DO SLEEP%';`) === '1', 10000);
  }
  return {
    async release() {
      sql(`KILL ${id};`);
      mysql.child.stdin.end();
      await mysql.done;
    },
  };
}

function indexCount(table) {
  return Number(sql(`SELECT COUNT(DISTINCT INDEX_NAME) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='${table}' AND INDEX_NAME IN ('lab_idx_a','lab_idx_b');`));
}

function releaseId() {
  const deployment = JSON.parse(kube(['get', 'deployment/snapflow', '-o', 'json']));
  return deployment.spec.template.spec.containers.find(container => container.name === 'app')
    .env.find(variable => variable.name === 'RELEASE_ID').value;
}

async function deploy(table, release, invalid = false) {
  const plan = join(temp, table + '.json');
  await writeFile(plan, JSON.stringify({ table, indexes: [
    { name: 'lab_idx_a', columns: ['owner_id', 'status'] },
    { name: 'lab_idx_b', columns: ['owner_id', invalid ? 'absent_column' : 'visit_date'] },
  ] }));
  return command(process.execPath, ['scripts/deploy-kubernetes.mjs', namespace, image, release, plan]);
}

function events(output) {
  return output.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
}

async function probeRetry(run, event) {
  const job = await until(() => run.output().match(/"name":"(snapflow-index-[a-f0-9]+)"/)?.[1], 10000);
  await until(() => {
    try {
      return kube(['logs', 'job/' + job]).includes('"event":"' + event + '"');
    } catch {
      return false; // Pending Pod or an image pull.
    }
  }, 30000);
}

function record(scenario, result, checkpoints = {}) {
  console.log(JSON.stringify({ scenario, exitCode: result.code, events: events(result.output), ...checkpoints }));
}

kube(['create', 'namespace', namespace]);
try {
  const resources = (await readFile('deploy/kubernetes/workloads.yaml', 'utf8'))
    .replaceAll('\r\n', '\n')
    .replace('snapflow-public-preflight:local', image)
    .replace('image: mysql:8.4\n', 'image: mysql:8.4.13\n')
    .replace("name: MYSQL_RANDOM_ROOT_PASSWORD\n              value: 'yes'",
      'name: MYSQL_ROOT_PASSWORD\n              value: ' + password);
  kube(['create', 'secret', 'generic', 'mysql-credentials', '--from-literal=password=' + password]);
  kube(['apply', '-f', '-'], resources);
  kube(['rollout', 'status', 'deployment/mysql', '--timeout=120s']);
  kube(['rollout', 'status', 'deployment/snapflow', '--timeout=120s']);
  sql(`CREATE USER 'index_job'@'%' IDENTIFIED BY '${migrationPassword}';
    GRANT SELECT, ALTER, INDEX ON snapflow.* TO 'index_job'@'%';
    GRANT SELECT ON performance_schema.setup_instruments TO 'index_job'@'%';
    GRANT SELECT ON performance_schema.metadata_locks TO 'index_job'@'%';
    GRANT SELECT ON performance_schema.threads TO 'index_job'@'%';`);
  kube(['create', 'secret', 'generic', 'snapflow-index-db',
    '--from-literal=url=jdbc:mysql://mysql:3306/snapflow?allowPublicKeyRetrieval=true&sslMode=DISABLED',
    '--from-literal=username=index_job', '--from-literal=password=' + migrationPassword]);
  sql(await readFile('docs/measurements/evidence/mysql-schedule-fixture.sql', 'utf8'));
  assert.equal(sql('SELECT COUNT(*) FROM campaign;'), '100000');
  for (const table of ['lab_blocked', 'lab_retry', 'lab_bad', 'lab_partial']) {
    sql(`CREATE TABLE ${table} LIKE campaign; INSERT INTO ${table} SELECT * FROM campaign;`);
  }

  // An idle reader keeps its metadata lock until the guarded job exhausts its retries.
  const idle = await holder('lab_blocked', false);
  try {
    const result = await (await deploy('lab_blocked', 'must-not-roll-out')).done;
    assert.notEqual(result.code, 0, result.output);
    assert.equal(events(result.output).filter(event => event.event === 'preflight_timeout').length, 3, result.output);
    assert.equal(indexCount('lab_blocked'), 0);
    assert.equal(releaseId(), 'local-initial');
    record('preflight_exhausted', result, { indexes: 0, rollout: releaseId() });
  } finally {
    await idle.release();
  }

  // An active reader can pass the idle-holder guard. MySQL bounds its actual DDL lock wait.
  const active = await holder('lab_retry', true);
  const run = await deploy('lab_retry', 'guarded-release');
  try {
    await probeRetry(run, 'ddl_lock_timeout');
    assert.equal(indexCount('lab_retry'), 0);
    assert.equal(releaseId(), 'local-initial');
  } finally {
    await active.release();
  }
  const recovered = await run.done;
  assert.equal(recovered.code, 0, recovered.output);
  assert.ok(events(recovered.output).some(event => event.event === 'applied' && event.attempt > 1), recovered.output);
  assert.equal(indexCount('lab_retry'), 2);
  assert.equal(releaseId(), 'guarded-release');
  record('ddl_timeout_then_recovery', recovered, { indexesAfterTimeout: 0, indexes: 2, rollout: releaseId() });

  const replay = await (await deploy('lab_retry', 'guarded-release')).done;
  assert.equal(replay.code, 0, replay.output);
  assert.ok(events(replay.output).some(event => event.event === 'already_applied'), replay.output);
  assert.equal(indexCount('lab_retry'), 2);
  record('replayed_success', replay, { indexes: 2 });

  // Control: independent DDL statements keep the first index when the second statement fails.
  sql('CREATE INDEX lab_idx_a ON lab_bad(owner_id, status);');
  assert.throws(() => sql('CREATE INDEX lab_idx_b ON lab_bad(owner_id, absent_column);'), /absent_column/);
  assert.equal(indexCount('lab_bad'), 1);
  console.log(JSON.stringify({ scenario: 'separate_ddl_control', indexesAfterFailure: 1 }));
  sql('DROP INDEX lab_idx_a ON lab_bad;');
  assert.equal(indexCount('lab_bad'), 0);

  const invalid = await (await deploy('lab_bad', 'must-not-roll-out', true)).done;
  assert.notEqual(invalid.code, 0, invalid.output);
  assert.match(invalid.output, /absent_column/);
  assert.equal(indexCount('lab_bad'), 0);
  assert.equal(releaseId(), 'guarded-release');
  record('invalid_second_index', invalid, { indexes: 0, rollout: releaseId() });

  sql('CREATE INDEX lab_idx_a ON lab_partial(owner_id, status);');
  const partial = await (await deploy('lab_partial', 'must-not-roll-out')).done;
  assert.notEqual(partial.code, 0, partial.output);
  assert.match(partial.output, /Partial index set detected/);
  assert.equal(indexCount('lab_partial'), 1);
  assert.equal(releaseId(), 'guarded-release');
  record('preexisting_partial_state', partial, { indexes: 1, rollout: releaseId() });
} finally {
  kube(['delete', 'namespace', namespace, '--wait=false']);
}
