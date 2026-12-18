import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const [repo, release, evidencePath] = process.argv.slice(2);
const gh = process.env.GH_EXECUTABLE ?? 'gh';
const workflow = 'deploy-eks.yml';
const namespace = 'snapflow-gate';
const kubeArgs = ['-n', namespace];
assert.match(repo ?? '', /^[\w-]+\/[\w.-]+$/);
assert.match(release ?? '', /^[a-f0-9]{40}$/);
assert.ok(evidencePath, 'Usage: verify-eks-index-gate.mjs OWNER/REPO RELEASE_SHA EVIDENCE_DIR');
const evidence = resolve(evidencePath);

function exec(bin, args, input) {
  return execFileSync(bin, args, {
    input, encoding: 'utf8', windowsHide: true, timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

const kube = (args, input) => exec('kubectl', [...kubeArgs, ...args], input);
const mysql = 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --batch --raw --skip-column-names --unbuffered snapflow';
const dbArgs = ['exec', '-i', 'deployment/mysql', '--', 'sh', '-c', mysql];
const sql = (input) => kube(dbArgs, input);
const countSql = `SELECT COUNT(DISTINCT INDEX_NAME) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA='snapflow' AND TABLE_NAME='campaign'
    AND INDEX_NAME IN ('exercise_owner_status_idx','exercise_owner_reapply_status_idx');`;

async function until(check, timeoutMs, intervalMs = 1500) {
  const deadline = performance.now() + timeoutMs;
  do {
    const value = check();
    if (value) return value;
    await wait(intervalMs);
  } while (performance.now() < deadline);
  throw new Error('Timed out observing the EKS exercise');
}

function child(bin, args) {
  const process = spawn(bin, args, { windowsHide: true });
  let output = '';
  process.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  process.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const done = once(process, 'close').then(([code]) => ({ code, output }));
  return { process, done, output: () => output };
}

async function holdReader() {
  const conn = child('kubectl', [...kubeArgs, ...dbArgs]);
  conn.process.stdin.write(`SELECT CONCAT('holder:', CONNECTION_ID());
    START TRANSACTION; SELECT id FROM campaign LIMIT 1; SELECT 'holder-ready';\n`);
  await until(() => conn.output().includes('holder-ready'), 30000);
  const id = conn.output().match(/holder:(\d+)/)?.[1];
  assert.ok(id);
  conn.process.stdin.write('DO SLEEP(1500);\n');
  await until(() => sql(`SELECT COUNT(*) FROM information_schema.PROCESSLIST
    WHERE ID=${id} AND COMMAND='Query' AND INFO LIKE 'DO SLEEP%';`) === '1', 30000);
  return { id, async release() {
    sql(`KILL ${id};`);
    conn.process.stdin.end();
    await conn.done;
  } };
}

function releaseAfterTimeout(id) {
  assert.match(id, /^\d+$/);
  // On the DB Pod, observe the actual server error and release the fixture before the next attempt.
  const history = `SELECT COUNT(*) FROM performance_schema.events_statements_history_long
    WHERE CURRENT_SCHEMA='snapflow' AND MYSQL_ERRNO=1205 AND SQL_TEXT LIKE 'ALTER TABLE %exercise_owner_status_idx%';`;
  const watcher = `
    set -eu
    export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"
    while [ "$(mysql -uroot -NBe "$2")" = 0 ]; do sleep 0.10; done
    count=$(mysql -uroot -NBe "$3")
    printf 'indexes-after-timeout:%s\\n' "$count"
    mysql -uroot -e "KILL $1"
  `;
  return child('kubectl', [...kubeArgs, 'exec', 'deployment/mysql', '--', 'sh', '-c',
    watcher, 'watcher', id, history, countSql]);
}

function deployment() {
  const state = JSON.parse(kube(['get', 'deployment/snapflow', '-o', 'json']));
  return {
    generation: state.metadata.generation,
    release: state.spec.template.spec.containers.find(c => c.name === 'app').env.find(v => v.name === 'RELEASE_ID').value,
  };
}

function runs() {
  return JSON.parse(exec(gh, ['run', 'list', '--repo', repo, '--workflow', workflow, '--event',
    'workflow_dispatch', '--limit', '15', '--json', 'databaseId,headSha,status,conclusion']));
}

async function dispatch() {
  const old = new Set(runs().map(run => run.databaseId));
  exec(gh, ['workflow', 'run', workflow, '--repo', repo, '--ref', 'main', '-f', 'exercise_index_gate=true']);
  const run = await until(() => runs().find(item => item.headSha === release && !old.has(item.databaseId)), 60000);
  console.log(JSON.stringify({ event: 'workflow_dispatched', runId: run.databaseId }));
  return run.databaseId;
}

async function runResult(id, expected) {
  const snapshot = () => JSON.parse(exec(gh, ['run', 'view', String(id), '--repo', repo, '--json',
    'status,conclusion,url,jobs']));
  const run = await until(() => {
    const value = snapshot();
    return value.status === 'completed' ? value : null;
  }, 30 * 60 * 1000, 12000);
  assert.equal(run.conclusion, expected, run.url);
  const steps = run.jobs.flatMap(job => job.steps);
  const schema = steps.find(step => step.name === 'Gate schema and roll out application');
  const smoke = steps.find(step => step.name === 'Verify released SHA on HTTPS');
  assert.equal(schema?.conclusion, expected);
  assert.equal(smoke?.conclusion, expected === 'success' ? 'success' : 'skipped');
  const dir = join(evidence, String(id));
  exec(gh, ['run', 'download', String(id), '--repo', repo, '--name', 'eks-release-evidence', '--dir', dir]);
  const raw = await readFile(join(dir, 'deployment.log'), 'utf8');
  const events = raw.split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  return { id, url: run.url, conclusion: run.conclusion, schema: schema.conclusion, smoke: smoke.conclusion, events, dir };
}

async function record(value) {
  await appendFile(join(evidence, 'checkpoints.jsonl'), JSON.stringify(value) + '\n');
  console.log(JSON.stringify(value));
}

const config = JSON.parse(exec('kubectl', ['config', 'view', '--minify', '-o', 'json']));
assert.match(config.contexts[0]?.context?.cluster ?? '', /^snapflow-gate-lab-/);
await mkdir(evidence, { recursive: true });
assert.equal(sql(countSql), '0', 'Use a fresh exercise database');
const before = deployment();

// Keep the same active reader in both cases and vary only when its lock is released.
const persistent = await holdReader();
let failedRun;
try {
  const seen = new Set(JSON.parse(kube(['get', 'jobs', '-o', 'json'])).items.map(job => job.metadata.name));
  failedRun = await dispatch();
  let polls = 0;
  await until(() => {
    const jobs = JSON.parse(kube(['get', 'jobs', '-o', 'json'])).items;
    const failedJob = jobs.find(job => !seen.has(job.metadata.name) && job.metadata.name.startsWith('snapflow-index-')
      && job.status?.conditions?.some(condition => condition.type === 'Failed' && condition.status === 'True'));
    if (!failedJob && polls++ % 4 === 0 && runs().find(run => run.databaseId === failedRun)?.status === 'completed') {
      throw new Error(`Workflow ${failedRun} finished without an observed failed migration Job`);
    }
    return failedJob;
  }, 23 * 60 * 1000, 3500);
  assert.equal(sql(countSql), '0');
  assert.deepEqual(deployment(), before);
  await record({ event: 'blocked_rollout', runId: failedRun, indexes: 0, deployment: before });
} finally {
  await persistent.release();
}
const failed = await runResult(failedRun, 'failure');
assert.equal(failed.events.filter(event => event.event === 'ddl_lock_timeout').length, 3);
await record({ event: 'failed_workflow_verified', ...failed, dir: undefined });

sql(`UPDATE performance_schema.setup_consumers SET ENABLED='YES'
  WHERE NAME IN ('events_statements_current','events_statements_history_long');
  TRUNCATE TABLE performance_schema.events_statements_history_long;`);
const active = await holdReader();
const watcher = releaseAfterTimeout(active.id);
let passed;
try {
  const id = await dispatch();
  const watched = watcher.done.then(async ({code, output}) => {
    assert.equal(code, 0, output);
    assert.match(output, /indexes-after-timeout:0/);
    await record({ event: 'verified_index_count_before_lock_release', runId: id, indexes: 0 });
  });
  const [finished] = await Promise.all([runResult(id, 'success'), watched]);
  assert.ok(finished.events.some(event => event.event === 'ddl_lock_timeout'));
  assert.ok(finished.events.some(event => event.event === 'applied' && event.attempt > 1));
  assert.equal(sql(countSql), '2');
  assert.equal(deployment().release, release);
  const smoke = JSON.parse((await readFile(join(finished.dir, 'deployment-smoke.jsonl'), 'utf8')).trim());
  assert.equal(smoke.release, release);
  assert.equal(smoke.checks, 4);
  passed = { event: 'retry_workflow_verified', ...finished, dir: undefined,
    indexesAfterTimeout: 0, indexesAfterRetry: 2, deployment: deployment(), publicSmoke: smoke };
} finally {
  if (watcher.process.exitCode === null) watcher.process.kill();
  try { await active.release(); } catch { /* The watcher already closed the fixture connection. */ }
}
await record(passed);
