import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = name => fileURLToPath(new URL('../' + name + '.mjs', import.meta.url));
function fixtureEnv(cwd, env) {
  const { NODE_TEST_CONTEXT: _testContext, ...childEnv } = env;
  return { ...childEnv, CODEX_HOME: join(dirname(cwd), 'codex-home') };
}
function run(cwd, args, env = process.env) {
  return spawnSync(process.execPath, args, {
    cwd, env: fixtureEnv(cwd, env),
    encoding: 'utf8', timeout: 600000, windowsHide: true,
  });
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'snapflow-deadline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(join(root, 'codex-home'));
  mkdirSync(repo);
  git(repo, 'init', '-qb', 'main');
  git(repo, 'config', 'user.name', 'Deadline fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'README.md'), 'baseline\n');
  writeFileSync(join(repo, 'check.mjs'), 'process.exit(0);\n');
  mkdirSync(join(repo, 'docs', 'measurements'), { recursive: true });
  writeFileSync(join(repo, 'docs', 'measurements', 'fixture.md'), 'baseline\n');
  writeFileSync(join(repo, 'docs', 'measurements', 'fresh.md'), 'baseline\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'baseline');
  return { root, repo, base: git(repo, 'rev-parse', 'HEAD') };
}

const childFixture = (marker, delay = 7000, detached = false) => `
import { spawn } from 'node:child_process';
const source = 'setTimeout(() => require("node:fs").writeFileSync(' + JSON.stringify(${JSON.stringify(marker)}) + ', "late"), ${delay})';
spawn(process.execPath, ['-e', source], { stdio: 'inherit', windowsHide: true, detached: ${detached} });
setTimeout(() => process.exit(1), Math.max(3000, ${delay}));
`;

test('worker launcher does not start a model after its absolute deadline', t => {
  const root = mkdtempSync(join(tmpdir(), 'snapflow-worker-deadline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prompt = join(root, 'prompt.txt');
  const launcher = join(root, 'worker.mjs');
  const marker = join(root, 'started');
  writeFileSync(prompt, 'Synthetic task');
  writeFileSync(launcher, 'import { writeFileSync } from "node:fs"; writeFileSync('
    + JSON.stringify(marker) + ', "started");');
  const result = run(root, [script('codex-session'), 'run', '--prompt-file', prompt, '--log-dir', root,
    '--timeout-ms', '10000', '--until-ms', String(Date.now() - 1)], {
    ...process.env, CODEX_SESSION_BINARY: process.execPath, CODEX_SESSION_ENTRY: launcher,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).notStarted, true);
  assert.equal(existsSync(marker), false);
});

test('integration CLI quarantines a timed-out verifier and permits a retry after inspection', async t => {
  const { root, repo, base } = fixture(t);
  const detachedMarker = join(root, 'late-detached');
  const armed = join(root, 'detached-pid');
  git(repo, 'switch', '-qc', 'candidate');
  const delayedWrite = 'setTimeout(() => require("node:fs").writeFileSync('
    + JSON.stringify(detachedMarker) + ', "late"), 9000)';
  const intermediate = 'const orphan = require("node:child_process").spawn(process.execPath, ["-e", '
    + JSON.stringify(delayedWrite) + '], {detached: true, stdio: "ignore", windowsHide: true});'
    + 'require("node:fs").writeFileSync(' + JSON.stringify(armed) + ', String(orphan.pid)); orphan.unref();';
  writeFileSync(join(repo, 'check.mjs'),
    'import { spawn } from "node:child_process";\n'
    + 'spawn(process.execPath, ["-e", ' + JSON.stringify(intermediate) + '], {stdio: "ignore", windowsHide: true});\n'
    + 'setTimeout(() => { process.exitCode = 1; }, 30000);\n');
  writeFileSync(join(repo, 'managed-failure.mjs'),
    'import { spawnSync } from "node:child_process";\n'
    + 'const result = spawnSync(process.execPath, ["-e", "process.exit(1)"], {stdio: "inherit"});\n'
    + 'process.exitCode = result.status;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'candidate');
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-qc', 'integrate/deadline', base);

  const started = Date.now();
  const result = run(repo, [script('integrate-worktree'), head, '--verify', 'check.mjs', '--verify-seconds', '4']);
  t.diagnostic('integration elapsedMs=' + (Date.now() - started));
  const lock = join(repo, '.git', 'snapflow-integration-pending');
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /timed out.*cleanup unconfirmed/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
  assert.equal(existsSync(armed), true, 'The intermediate process did not start a detached descendant');
  assert.equal(existsSync(lock), true);
  const rejected = run(repo, [script('integrate-worktree'), head, '--verify', 'check.mjs']);
  assert.equal(rejected.status, 2, rejected.stderr);
  const orphanPid = Number(readFileSync(armed, 'utf8'));
  const stillWriting = () => {
    if (existsSync(detachedMarker)) return false;
    try { process.kill(orphanPid, 0); } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
    return true;
  };
  const markerDeadline = Date.now() + 15000;
  while (stillWriting() && Date.now() < markerDeadline) await setTimeout(50);
  assert.equal(stillWriting(), false, 'The detached fixture is still running');
  t.diagnostic('detached marker after timeout=' + existsSync(detachedMarker));
  git(repo, 'merge', '--abort');
  rmSync(lock);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: repo }).status, 1);
  const recovered = run(repo, [script('integrate-worktree'), head, '--verify', 'managed-failure.mjs']);
  assert.equal(recovered.status, 1, recovered.stderr);
  assert.match(recovered.stderr, /verification failed/);
  writeFileSync(lock, base);
  const quarantined = run(repo, [script('integrate-worktree'), head, '--verify', 'check.mjs']);
  assert.equal(quarantined.status, 2, quarantined.stderr);
  assert.match(quarantined.stderr, /Integration is locked/);
  rmSync(lock);
  git(repo, 'switch', 'candidate');
  writeFileSync(join(repo, 'check.mjs'), 'process.exit(0);\n');
  git(repo, 'commit', '-qam', 'replace delayed verifier');
  const fixed = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', 'integrate/deadline');
  assert.equal(run(repo, [script('integrate-worktree'), fixed, '--verify', 'check.mjs']).status, 0);
});

test('integration CLI preserves its quarantine when a Git hook times out', async t => {
  const { root, repo, base } = fixture(t);
  git(repo, 'switch', '-qc', 'hook-candidate');
  writeFileSync(join(repo, 'README.md'), 'candidate\n');
  git(repo, 'commit', '-qam', 'candidate');
  const revision = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'switch', '-qc', 'integrate/hook', base);
  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  const hook = join(hooks, 'pre-commit');
  const finished = join(root, 'hook-finished');
  const source = 'setTimeout(() => require("node:fs").writeFileSync(' + JSON.stringify(finished) + ', "late"), 12000)';
  writeFileSync(hook, '#!/bin/sh\nexec node -e ' + "'" + source.replaceAll("'", "'\\''") + "'" + ' >/dev/null 2>&1\n');
  chmodSync(hook, 0o755);
  git(repo, 'config', 'core.hooksPath', hooks);
  const result = run(repo, [script('integrate-worktree'), revision, '--verify', 'check.mjs']);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /Git command stopped/);
  assert.equal(existsSync(join(repo, '.git', 'snapflow-integration-pending')), true);
  const repeated = run(repo, [script('integrate-worktree'), revision, '--verify', 'check.mjs']);
  assert.equal(repeated.status, 2, repeated.stderr);
  assert.match(repeated.stderr, /Integration is locked/);
  const hookDeadline = Date.now() + 4000;
  while (!existsSync(finished) && Date.now() < hookDeadline) await setTimeout(50);
});

test('queue CLI preserves a timed-out worker and skips dependent calls on resume', t => {
  const { root, repo, base } = fixture(t);
  const queue = join(root, 'queue');
  mkdirSync(queue);
  const marker = join(root, 'late');
  const launcher = join(root, 'worker.mjs');
  writeFileSync(launcher, `import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import { appendFileSync } from 'node:fs';
const id = basename(process.cwd());
const targets = { independent: 'docs/measurements/fixture.md', fresh: 'docs/measurements/fresh.md' };
appendFileSync(targets[id] ?? 'README.md', id + '\\n');
if (id === 'stalled') {
` + childFixture(marker, 12000, true).replace("import { spawn } from 'node:child_process';", "") + `
} else {
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:2,output_tokens:1}}));
}
`);
  const addTask = id => {
    const worktree = join(root, id);
    const dir = join(queue, id);
    mkdirSync(dir);
    git(repo, 'worktree', 'add', '-q', '--detach', worktree, base);
    const scope = id === 'independent' ? 'docs/measurements/fixture.md'
      : ['held', 'overlap', 'fresh'].includes(id) ? 'docs/measurements/' + id + '.md' : 'README.md';
    writeFileSync(join(dir, 'task.json'), JSON.stringify({
      id, goal: 'Write a synthetic result', worktree, base, level: 'quick', author: 'fixture',
      requirements: [{ id: 'result', text: 'Write the task id' }],
      criteria: [{ id: 'result', requirement: 'result', kind: 'normal', check: 'diff', expected: 'A clean diff' }],
      scope: [scope], dependsOn: id === 'dependent' ? ['stalled'] : [],
      resources: ['held', 'overlap'].includes(id) ? ['synthetic-db'] : [], dependencies: [],
      budget: { verificationSeconds: 30, verificationRuns: 2, workerSeconds: 480, implementSeconds: id === 'stalled' ? 2 : 30,
        tokens: 100, repairs: 1 },
    }));
    const pin = run(repo, [script('task-completion'), 'pin', dir]);
    assert.equal(pin.status, 0, pin.stderr || pin.stdout);
    if (id === 'held') {
      writeFileSync(join(dir, 'queue-state.json'), JSON.stringify({ spentSeconds: 1, calls: [{
        phase: 'implement', status: 'interrupted', tokens: null, stopReason: 'implement cleanup unconfirmed',
      }] }));
      writeFileSync(join(worktree, 'AGENTS.md'), 'Changed synthetic policy\n');
    }
  };
  for (const id of ['stalled', 'independent', 'dependent', 'held', 'overlap']) addTask(id);
  const env = { ...process.env, CODEX_SESSION_BINARY: process.execPath, CODEX_SESSION_ENTRY: launcher };
  const args = [script('run-task-queue'), queue, '3', '540'];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = run(repo, args, env);
    assert.equal(result.status, 1, result.stderr);
    const rows = Object.fromEntries(JSON.parse(result.stdout).tasks.map(row => [row.id, row]));
    assert.match(rows.stalled.reason, /implement stage timed out; cleanup unconfirmed/);
    assert.equal(rows.stalled.workerCalls, 1);
    assert.equal(rows.independent.status, 'ready', rows.independent.reason);
    assert.equal(rows.independent.workerCalls, 1);
    assert.deepEqual(rows.dependent.waiting, ['stalled']);
    assert.equal(rows.dependent.workerCalls, 0);
    assert.match(rows.overlap.reason, /Waiting for cleanup/);
    assert.equal(rows.overlap.workerCalls, 0);
    assert.equal(rows.held.workerCalls, 1);
    assert.match(readFileSync(join(root, 'stalled', 'README.md'), 'utf8'), /stalled/);
  }
  const stalled = join(queue, 'stalled');
  assert.equal(existsSync(join(stalled, 'worker-recovery.json')), true);
  writeFileSync(join(stalled, 'queue-state.json'), '{');
  addTask('fresh');
  const corrupted = run(repo, args, env);
  assert.equal(corrupted.status, 1, corrupted.stderr);
  const rows = Object.fromEntries(JSON.parse(corrupted.stdout).tasks.map(row => [row.id, row]));
  assert.match(rows.overlap.reason, /Waiting for cleanup/);
  assert.equal(rows.overlap.workerCalls, 0);
  assert.equal(rows.fresh.status, 'ready', rows.fresh.reason);
});

test('queue CLI retains the candidate and quarantine when a Git write times out', async t => {
  const { root, repo, base } = fixture(t);
  git(repo, 'switch', '-qc', 'task/write-timeout');
  const queue = join(root, 'queue');
  const task = join(queue, 'git-write');
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, 'task.json'), JSON.stringify({
    id: 'git-write', goal: 'Exercise a timed-out Git hook', worktree: repo, base, level: 'quick', author: 'fixture',
    requirements: [{ id: 'result', text: 'Modify the fixture README' }],
    criteria: [{ id: 'diff', requirement: 'result', kind: 'normal', check: 'diff', expected: 'Clean diff' }],
    scope: ['README.md'], resources: [], dependencies: [],
    budget: { verificationSeconds: 30, verificationRuns: 2, workerSeconds: 150, tokens: 100, repairs: 0 },
  }));
  assert.equal(run(repo, [script('task-completion'), 'pin', task]).status, 0);
  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  const hook = join(hooks, 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\nexec node -e ' + "'setTimeout(() => {}, 17000)'" + ' >/dev/null 2>&1\n');
  chmodSync(hook, 0o755);
  git(repo, 'config', 'core.hooksPath', hooks);
  const launcher = join(root, 'worker.mjs');
  writeFileSync(launcher, 'import { appendFileSync } from "node:fs"; appendFileSync("README.md", "synthetic worker\\n");'
    + 'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:2,output_tokens:1}}));');
  const env = { ...process.env, CODEX_SESSION_BINARY: process.execPath, CODEX_SESSION_ENTRY: launcher };
  const args = [script('run-task-queue'), queue, '1', '120'];
  const result = run(repo, args, env);
  assert.equal(result.status, 1, result.stderr);
  const [row] = JSON.parse(result.stdout).tasks;
  assert.match(row.reason, /Git stage stopped; cleanup unconfirmed/);
  assert.equal(existsSync(join(task, 'worker-recovery.json')), true);
  const replay = run(repo, args, env);
  assert.equal(replay.status, 1, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).tasks[0].workerCalls, 1);
  assert.match(readFileSync(join(repo, 'README.md'), 'utf8'), /synthetic worker/);
});

test('verification budget, batch deferral and independent review use distinct outcomes', async t => {
  const { root, repo, base } = fixture(t);
  const queue = join(root, 'queue');
  const task = join(queue, 'feature');
  mkdirSync(task, { recursive: true });
  git(repo, 'switch', '-qc', 'task/feature');
  const target = join(repo, 'synthetic.test.mjs');
  const marker = join(root, 'late-verification');
  const startedMarker = join(root, 'verifier-started');
  const releaseMarker = join(root, 'verifier-release');
  const releasedMarker = join(root, 'verifier-released');
  writeFileSync(join(task, 'task.json'), JSON.stringify({
    id: 'feature', goal: 'Verify a synthetic result', worktree: repo, base, level: 'feature', author: 'fixture',
    requirements: [{ id: 'result', text: 'Exercise machine and review checks' }],
    criteria: ['normal', 'failure', 'boundary'].map(kind => ({
      id: kind, requirement: 'result', kind, check: 'node-test', expected: 'Check completes',
    })),
    scope: ['synthetic.test.mjs'], resources: [], dependencies: [],
    budget: { verificationSeconds: 12, verificationRuns: 3, workerSeconds: 480, reviewSeconds: 2, tokens: 100, repairs: 1 },
  }));
  const gate = script('task-completion');
  assert.equal(run(repo, [gate, 'pin', task]).status, 0);
  writeFileSync(target, "if (process.env.SNAPFLOW_FIXTURE_CHECK === 'fail') process.exit(1);\n"
    + 'if (process.env.SNAPFLOW_FIXTURE_CHECK === "delay") {\n'
    + childFixture(marker, 24000).replace("import { spawn } from 'node:child_process';",
      "const { spawn } = await import('node:child_process');") + '}\n'
    + 'if (process.env.SNAPFLOW_FIXTURE_CHECK === "interrupt") {\n'
    + 'const fs = await import("node:fs");\n'
    + 'fs.writeFileSync(' + JSON.stringify(startedMarker) + ', String(process.pid));\n'
    + 'for (let i = 0; i < 240 && !fs.existsSync(' + JSON.stringify(releaseMarker) + '); i++) {\n'
    + '  await new Promise(resolve => setTimeout(resolve, 50));\n'
    + '}\nfs.writeFileSync(' + JSON.stringify(releasedMarker) + ', "released");\n}\n');
  git(repo, 'add', 'synthetic.test.mjs');
  git(repo, 'commit', '-qm', 'candidate');
  const head = git(repo, 'rev-parse', 'HEAD');
  const verification = join(task, 'verification.json');
  const verify = variables => JSON.parse(run(repo, [gate, 'verify', task], { ...process.env, ...variables }).stdout);
  assert.equal(verify({ SNAPFLOW_VERIFY_UNTIL: String(Date.now()) }).status, 'verification-needed');
  assert.equal(existsSync(verification), false);
  assert.equal(verify({ SNAPFLOW_FIXTURE_CHECK: 'fail' }).status, 'repair-needed');
  assert.equal(JSON.parse(readFileSync(verification, 'utf8')).attempts, 1);
  const timedOut = verify({ SNAPFLOW_FIXTURE_CHECK: 'delay' });
  assert.equal(timedOut.status, 'blocked');
  assert.match(timedOut.reason, /Verification cleanup unconfirmed/);
  const receipt = JSON.parse(readFileSync(verification, 'utf8'));
  assert.equal(receipt.attempts, 2);
  receipt.observations.at(-1).status = 'cleanup-unconfirmed';
  writeFileSync(verification, JSON.stringify(receipt));
  const recovery = join(task, 'verification-recovery.json');
  writeFileSync(recovery, JSON.stringify({ head, check: 'node-test' }));
  const status = () => JSON.parse(run(repo, [gate, 'status', task]).stdout);
  assert.match(status().reason, /cleanup unconfirmed/);
  rmSync(recovery);
  assert.equal(status().status, 'verification-needed');
  assert.equal(verify({}).status, 'review-needed');

  // A second committed head permits a new verification. Kill the supervisor
  // after the selected command starts, then check the durable gate state.
  writeFileSync(target, readFileSync(target, 'utf8') + '// next candidate\n');
  git(repo, 'commit', '-qam', 'next candidate');
  const nextHead = git(repo, 'rev-parse', 'HEAD');
  assert.notEqual(nextHead, head);
  rmSync(verification);
  const supervisor = spawn(process.execPath, [gate, 'verify', task], {
    cwd: repo, env: fixtureEnv(repo, { ...process.env, SNAPFLOW_FIXTURE_CHECK: 'interrupt' }),
    stdio: 'ignore', windowsHide: true,
  });
  const exited = once(supervisor, 'exit');
  try {
    const startDeadline = Date.now() + 60000;
    while (!existsSync(startedMarker) && supervisor.exitCode === null && Date.now() < startDeadline) await setTimeout(50);
    assert.equal(existsSync(startedMarker), true, 'The selected verifier did not start');
    assert.equal(existsSync(recovery), true, 'The running verifier has no durable marker');
    supervisor.kill('SIGKILL');
    await exited;
    assert.match(status().reason, /cleanup unconfirmed/);
  } finally {
    if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill('SIGKILL');
    writeFileSync(releaseMarker, 'release');
  }
  const releaseDeadline = Date.now() + 15000;
  const fixturePid = Number(readFileSync(startedMarker, 'utf8'));
  const fixtureAlive = () => {
    if (existsSync(releasedMarker)) return false;
    try { process.kill(fixturePid, 0); } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
    return true;
  };
  while (fixtureAlive() && Date.now() < releaseDeadline) await setTimeout(50);
  assert.equal(fixtureAlive(), false, 'The interrupted verifier did not exit its fixture');
  rmSync(recovery);
  assert.equal(verify({}).status, 'review-needed');

  const reviewer = join(root, 'review.mjs');
  const reviewMarker = join(root, 'late-review');
  writeFileSync(reviewer, childFixture(reviewMarker));
  const env = { ...process.env, CODEX_SESSION_BINARY: process.execPath, CODEX_SESSION_ENTRY: reviewer };
  const args = [script('run-task-queue'), queue, '1', '540'];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = run(repo, args, env);
    assert.equal(result.status, 1, result.stderr);
    const [row] = JSON.parse(result.stdout).tasks;
    assert.match(row.reason, /review stage timed out; cleanup unconfirmed/);
    assert.equal(row.reviewCalls, 1);
  }
  const blocked = verify({});
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /Worker cleanup unconfirmed/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), nextHead);
  assert.equal(git(repo, 'status', '--porcelain'), '');

});

test('overlapping verifiers cannot reuse the same remaining attempt', async t => {
  const { root, repo, base } = fixture(t);
  git(repo, 'switch', '-qc', 'task/attempt-race');
  const task = join(root, 'task');
  const recovery = join(task, 'verification-recovery.json');
  const count = join(root, 'checks');
  const paused = join(root, 'before-lock');
  const release = join(root, 'release-lock');
  const preload = join(root, 'pause-verifier.cjs');
  const gate = script('task-completion');
  mkdirSync(task);
  writeFileSync(join(task, 'task.json'), JSON.stringify({
    id: 'attempt-race', goal: 'Count verifier starts', worktree: repo, base, level: 'feature', author: 'fixture',
    requirements: [{ id: 'result', text: 'Preserve a one-attempt budget' }],
    criteria: ['normal', 'failure', 'boundary'].map(kind => ({
      id: kind, requirement: 'result', kind, check: 'node-test', expected: 'Check completes',
    })),
    scope: ['count.test.mjs'], resources: [], dependencies: [],
    budget: { verificationSeconds: 30, verificationRuns: 1 },
  }));
  const pin = run(repo, [gate, 'pin', task]);
  assert.equal(pin.status, 0, pin.stdout + pin.stderr);
  writeFileSync(join(repo, 'count.test.mjs'),
    'import { appendFileSync } from "node:fs";\nappendFileSync(' + JSON.stringify(count) + ', "start\\n");\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'count test starts');
  writeFileSync(preload, `
    const fs = require('node:fs');
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...args) => {
      if (path === ${JSON.stringify(recovery)}) {
        write(${JSON.stringify(paused)}, 'before marker creation');
        const limit = Date.now() + 30000;
        const wake = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < limit) Atomics.wait(wake, 0, 0, 20);
        if (!fs.existsSync(${JSON.stringify(release)})) throw new Error('Fixture release timed out');
      }
      return write(path, ...args);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const first = spawn(process.execPath, ['--require', preload, gate, 'verify', task], {
    cwd: repo, env: fixtureEnv(repo, process.env), stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  let stdout = '';
  first.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  const closed = once(first, 'close');
  try {
    const deadline = Date.now() + 20000;
    while (!existsSync(paused) && first.exitCode === null && Date.now() < deadline) await setTimeout(25);
    assert.equal(existsSync(paused), true, 'Fixture did not reach marker creation');
    t.diagnostic('Prepared two CLI verifiers with one permitted attempt');
    const competing = run(repo, [gate, 'verify', task]);
    assert.equal(JSON.parse(competing.stdout).status, 'review-needed', competing.stdout + competing.stderr);
  } finally {
    writeFileSync(release, 'continue');
    await closed;
  }
  const starts = readFileSync(count, 'utf8').trim().split('\n').length;
  t.diagnostic('Selected verifier starts: ' + starts);
  assert.equal(starts, 1);
  assert.match(JSON.parse(stdout).reason, /Verification retry budget exhausted/);
  assert.equal(existsSync(recovery), false);
});
