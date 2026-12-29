import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { runQueue } from '../run-task-queue.mjs';
import { readTaskPolicy, usesCaseInsensitivePaths } from '../task-policy.mjs';

// Leave headroom for Git process startup on Windows; the reservation test still exhausts its full budget.
const fixtureWorkerSeconds = 180;
const policyRoot = mkdtempSync(join(tmpdir(), 'snapflow-queue-policy-'));
process.env.CODEX_HOME = policyRoot;
after(() => rmSync(policyRoot, { recursive: true, force: true }));
const gate = fileURLToPath(new URL('../task-completion.mjs', import.meta.url));
const prepare = fileURLToPath(new URL('../prepare-task-queue.mjs', import.meta.url));
const runner = new URL('../run-task-queue.mjs', import.meta.url).href;
const cases = [
  { file: 'task.json', contents: '{' },
  { file: 'queue-state.json', contents: '{' },
  { file: 'queue-state.json', contents: '{"calls":null,"spentSeconds":0}' },
  { file: 'queue-state.json', contents: '{"calls":[],"spentSeconds":3,"reservedThroughSeconds":2}' },
];

test('routed batch previews independent groups, rejects overlaps and passes base policy to both phases', async t => {
  const root = mkdtempSync(join(tmpdir(), 'snapflow-queue-routing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const output = join(root, 'output');
  const manifest = join(root, 'batch.json');
  mkdirSync(repo);
  mkdirSync(output);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Queue fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(repo, 'domain'));
  mkdirSync(join(repo, 'unrelated'));
  mkdirSync(join(repo, 'docs', 'measurements'), { recursive: true });
  for (const [path, content] of Object.entries({
    'AGENTS.md': 'Common policy\n',
    'domain/AGENTS.md': 'Inactive policy\n',
    'domain/AGENTS.override.md': 'Domain policy\n',
    'domain/result.mjs': 'export const result = 0;\n',
    'unrelated/AGENTS.md': 'Unrelated policy\n',
    'README.md': 'Initial note\n',
    'docs/measurements/independent.md': 'Independent note\n',
    'result.test.mjs': "import assert from 'node:assert/strict';\nimport { result } from './domain/result.mjs';\nassert.equal(result, 1);\n",
  })) writeFileSync(join(repo, path), content);
  git('add', '.');
  git('commit', '-qm', 'fixture base');
  const base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  writeFileSync(join(repo, 'domain', 'AGENTS.override.md'), 'Uncommitted policy\n');
  assert.deepEqual(readTaskPolicy(repo, base, ['domain/result.mjs']).rules, [
    { path: 'AGENTS.md', content: 'Common policy' },
    { path: 'domain/AGENTS.override.md', content: 'Domain policy' },
  ]);
  const upperCaseScope = readTaskPolicy(repo, base, ['DOMAIN/result.mjs']);
  assert.deepEqual(upperCaseScope, readTaskPolicy(repo, base,
    usesCaseInsensitivePaths(repo) ? ['domain/result.mjs'] : ['missing/result.mjs']));
  const spec = (id, path, resources = [], dependsOn = []) => ({
    id, goal: 'Update a synthetic file', requestIds: [id], level: 'auto', author: 'fixture',
    requirements: [{ id: 'result', text: 'Write a fixture value' }],
    criteria: (path.endsWith('.mjs') ? ['normal', 'failure', 'boundary'] : ['normal']).map(kind =>
      ({ id: kind, requirement: 'result', kind, check: path.endsWith('.mjs') ? 'node-test' : 'diff', expected: 'Fixture result' })),
    scope: [path], resources, dependsOn, dependencies: [],
    budget: { verificationSeconds: 30, verificationRuns: 2, workerSeconds: 120, tokens: 100, repairs: 0 },
  });
  const plan = { id: 'routing', base, requests: ['domain', 'second', 'third'], tasks: [
    spec('domain', 'domain/result.mjs', ['port']),
    spec('second', 'README.md', ['port'], ['domain']),
    spec('third', 'docs/measurements/independent.md'),
  ] };
  function prepareWith(value, ...args) {
    writeFileSync(manifest, JSON.stringify(value));
    return spawnSync(process.execPath, [prepare, ...args.map(arg => arg === 'MANIFEST' ? manifest : arg)],
      { cwd: repo, encoding: 'utf8' });
  }
  const dryRun = prepareWith(plan, '--plan', 'MANIFEST');
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.deepEqual(JSON.parse(dryRun.stdout).waves, [['domain', 'third'], ['second']]);
  for (const [update, reason] of [
    [draft => draft.requests.push('missing'), /Unassigned requests/],
    [draft => { delete draft.requests; }, /Declare unique request IDs/],
    [draft => { draft.tasks[1].scope = [usesCaseInsensitivePaths(repo) ? 'DOMAIN' : 'domain']; }, /Overlapping write scopes/],
    [draft => { draft.tasks[0].dependsOn = ['second']; }, /Dependency cycle/],
    [draft => { draft.tasks[0].dependencies = ['f'.repeat(40)]; }, /missing from the batch base/],
  ]) {
    const draft = structuredClone(plan);
    update(draft);
    const rejected = prepareWith(draft, 'MANIFEST', output);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, reason);
    assert.ok(!existsSync(join(output, 'batch-routing')));
  }
  const prepared = prepareWith(plan, 'MANIFEST', output);
  assert.equal(prepared.status, 0, prepared.stderr);
  const { queue, tasks } = JSON.parse(prepared.stdout);
  assert.equal(new Set(tasks.map(task => task.worktree)).size, 3);
  const calls = [];
  const result = await runQueue(queue, async ({ spec, phase, brief }) => {
    calls.push([spec.id, phase]);
    const expected = spec.id === 'domain' ? ['AGENTS.md', 'domain/AGENTS.override.md'] : ['AGENTS.md'];
    assert.deepEqual(brief.repositoryPolicy.rules.map(rule => rule.path), expected);
    assert.equal(brief.repositoryPolicy.base, base);
    if (phase === 'implement') {
      writeFileSync(join(spec.worktree, spec.scope[0]),
        spec.id === 'domain' ? 'export const result = 1;\n' : 'Synthetic result\n');
      return { tokens: 7 };
    }
    assert.ok(brief.verification.observations.every(row => row.status === 'passed'));
    return { tokens: 7, output: {
      policyFindings: [],
      criteria: brief.criteria.map(({ id }) => ({ id, passed: true, reason: 'Synthetic criterion passed' })),
    } };
  });
  assert.deepEqual(result.counts, { ready: 3 }, JSON.stringify(result.tasks));
  const reviewer = calls.findIndex(row => row.join(':') === 'domain:review');
  const dependent = calls.findIndex(row => row.join(':') === 'second:implement');
  assert.ok(reviewer >= 0 && dependent > reviewer);
  assert.equal(git('rev-parse', 'HEAD'), base);
});

for (const { file, contents } of cases) {
  test(`isolates ${file} containing ${contents}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'snapflow-queue-isolation-'));
    try {
      const repo = join(root, 'repo');
      const queue = join(root, 'queue');
      mkdirSync(repo);
      mkdirSync(queue);
      const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'config', 'user.name', 'Queue fixture');
      git(repo, 'config', 'user.email', 'fixture@example.invalid');
      git(repo, 'config', 'commit.gpgsign', 'false');
      writeFileSync(join(repo, 'README.md'), 'Initial note\n');
      git(repo, 'add', 'README.md');
      git(repo, 'commit', '-qm', 'fixture base');
      const base = git(repo, 'rev-parse', 'HEAD');
      for (const id of ['damaged', 'dependent', 'independent']) {
        const worktree = join(root, id);
        const task = join(queue, id);
        mkdirSync(task);
        git(repo, 'worktree', 'add', '-q', '--detach', worktree, base);
        writeFileSync(join(task, 'task.json'), JSON.stringify({
          id, goal: 'Write a synthetic result', worktree, base, level: 'quick', author: 'fixture',
          requirements: [{ id: 'result', text: 'Write the task id' }],
          criteria: [{ id: 'result', requirement: 'result', kind: 'normal', check: 'diff', expected: 'A clean diff' }],
          scope: ['README.md'], dependsOn: id === 'dependent' ? ['damaged'] : [], resources: [], dependencies: [],
          budget: { verificationSeconds: 20, verificationRuns: 2, workerSeconds: fixtureWorkerSeconds, tokens: 100, repairs: 0 },
        }));
        execFileSync(process.execPath, [gate, 'pin', task]);
      }
      const path = join(queue, 'damaged', file);
      const original = existsSync(path) ? readFileSync(path, 'utf8') : null;
      writeFileSync(path, contents);
      const calls = [];
      const worker = async ({ spec }) => {
        calls.push(spec.id);
        writeFileSync(join(spec.worktree, 'README.md'), spec.id + '\n');
        return { tokens: 7 };
      };
      const report = await runQueue(queue, worker);

      assert.deepEqual(calls, ['independent']);
      const rows = new Map(report.tasks.map(row => [row.id, row]));
      assert.deepEqual(report.counts, { blocked: 1, queued: 1, ready: 1 });
      assert.ok(rows.get('damaged').reason.includes(file));
      assert.equal(rows.get('damaged').workerCalls, null);
      assert.deepEqual(rows.get('dependent').waiting, ['damaged']);
      assert.equal(rows.get('independent').tokens, 7);
      assert.equal(readFileSync(path, 'utf8'), contents);
      assert.equal(git(join(root, 'damaged'), 'rev-parse', 'HEAD'), base);
      assert.equal(git(join(root, 'dependent'), 'rev-parse', 'HEAD'), base);
      assert.deepEqual(JSON.parse(readFileSync(join(queue, 'report.json'), 'utf8')), report);

      if (original === null) rmSync(path);
      else writeFileSync(path, original);
      const resumed = await runQueue(queue, worker);
      assert.deepEqual(resumed.counts, { ready: 3 });
      assert.deepEqual(calls, ['independent', 'damaged', 'dependent']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('a terminated supervisor does not grant the same worker time twice', async () => {
  const root = mkdtempSync(join(tmpdir(), 'snapflow-queue-crash-'));
  try {
    const repo = join(root, 'repo');
    const worktree = join(root, 'candidate');
    const queue = join(root, 'queue');
    const task = join(queue, 'crash');
    mkdirSync(repo);
    mkdirSync(task, { recursive: true });
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'README.md'), 'Initial note\n');
    git(repo, 'add', 'README.md');
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture base');
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'worktree', 'add', '-q', '--detach', worktree, base);
    writeFileSync(join(task, 'task.json'), JSON.stringify({
      id: 'crash', goal: 'Write a result', worktree, base, level: 'quick', author: 'fixture',
      requirements: [{ id: 'result', text: 'Write the result' }],
      criteria: [{ id: 'diff', requirement: 'result', kind: 'normal', check: 'diff', expected: 'A clean diff' }],
      scope: ['README.md'], resources: [], dependencies: [],
      budget: { verificationSeconds: 20, verificationRuns: 2, workerSeconds: fixtureWorkerSeconds, tokens: 100, repairs: 1 },
    }));
    execFileSync(process.execPath, [gate, 'pin', task]);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { runQueue } from ${JSON.stringify(runner)};
      await runQueue(process.argv[1], async () => process.exit(86));
    `, queue], { encoding: 'utf8', timeout: 180_000 });
    assert.equal(child.status, 86, child.stderr);
    const historyFile = join(task, 'queue-state.json');
    const history = JSON.parse(readFileSync(historyFile, 'utf8'));
    // A history written by an older supervisor has no reservation timestamp.
    delete history.reservationStartedAt;
    writeFileSync(historyFile, JSON.stringify(history));
    let resumedCalls = 0;
    const resumed = await runQueue(queue, async () => { resumedCalls++; return { tokens: 0 }; });
    assert.equal(resumedCalls, 0, 'the restarted supervisor reused the reserved worker seconds');
    assert.equal(resumed.tasks[0].status, 'blocked');
    assert.equal(resumed.tasks[0].reason, 'Worker wall-time budget exhausted');
    assert.equal(git(worktree, 'rev-parse', 'HEAD'), base);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixtureProcess(source, ...args) {
  return spawn(process.execPath, ['--input-type=module', '-e', source, ...args], {
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
}

async function fixtureReady(child) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 240_000);
  try {
    const status = await Promise.race([
      once(child.stdout, 'data', { signal: deadline.signal }).then(([data]) => data.toString().trim()),
      once(child, 'exit', { signal: deadline.signal }).then(([code]) => String(code)),
    ]);
    assert.equal(status, 'ready');
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}

async function killFixture(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

test('force-killed supervisor resumes without replaying ready work or admitting an old child', async () => {
  const root = mkdtempSync(join(tmpdir(), 'snapflow-queue-kill-'));
  const repo = join(root, 'repo');
  const queue = join(root, 'queue');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const status = id => {
    const result = spawnSync(process.execPath, [gate, 'status', join(queue, id)], { encoding: 'utf8' });
    return JSON.parse(result.stdout).status;
  };
  let supervisor;
  let orphan;
  try {
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 'Queue fixture');
    git(repo, 'config', 'user.email', 'fixture@example.invalid');
    git(repo, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(repo, 'README.md'), 'Initial note\n');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-qm', 'fixture base');
    const base = git(repo, 'rev-parse', 'HEAD');
    for (const id of ['done', 'pending', 'returned', 'committed']) {
      const worktree = join(root, id);
      const task = join(queue, id);
      mkdirSync(task, { recursive: true });
      git(repo, 'worktree', 'add', '-q', '--detach', worktree, base);
      writeFileSync(join(task, 'task.json'), JSON.stringify({
        id, goal: 'Write a result', worktree, base, level: 'quick', author: 'fixture',
        requirements: [{ id: 'result', text: 'Write the result' }],
        criteria: [{ id: 'diff', requirement: 'result', kind: 'normal', check: 'diff', expected: 'A clean diff' }],
        scope: ['README.md'], resources: [], dependencies: [], dependsOn: id === 'done' ? [] : [id === 'pending' ? 'done' : 'pending'],
        budget: { verificationSeconds: 30, verificationRuns: 2, workerSeconds: 300, tokens: 100, repairs: 0 },
      }));
      execFileSync(process.execPath, [gate, 'pin', task]);
    }
    const leaseFile = join(root, 'previous-lease.json');
    supervisor = fixtureProcess(`
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { runQueue } from RUNNER_URL;
      await runQueue(process.argv[1], async ({ spec, leaseEnv }) => {
        writeFileSync(join(spec.worktree, "README.md"), spec.id + "\\n");
        if (spec.id === "done") return { tokens: 7 };
        writeFileSync(process.argv[2], JSON.stringify(leaseEnv));
        console.log("ready");
        await new Promise(resolve => setTimeout(resolve, 300_000));
      }, { concurrency: 1 });
    `.replace('RUNNER_URL', JSON.stringify(runner)), queue, leaseFile);
    await fixtureReady(supervisor);
    assert.equal(status('done'), 'ready');
    assert.notEqual(status('pending'), 'ready');
    await assert.rejects(runQueue(queue), /Queue is busy/);

    const leaseModule = new URL('../task-queue-lease.mjs', import.meta.url).href;
    orphan = fixtureProcess(`
      import { readFileSync } from "node:fs";
      import { joinQueueLease } from LEASE_URL;
      joinQueueLease(JSON.parse(readFileSync(process.argv[1], "utf8")));
      console.log("ready");
      await new Promise(resolve => setTimeout(resolve, 60_000));
    `.replace('LEASE_URL', JSON.stringify(leaseModule)), leaseFile);
    await fixtureReady(orphan);
    await killFixture(supervisor);
    await assert.rejects(runQueue(queue), /a child from its previous run is still active/);
    await killFixture(orphan);

    // Replay the two checkpoints on either side of the supervisor's Git commit.
    for (const id of ['returned', 'committed']) {
      const cwd = join(root, id);
      writeFileSync(join(cwd, 'README.md'), id + '\n');
      git(cwd, 'add', 'README.md');
      const pendingResult = { head: base, tree: git(cwd, 'write-tree') };
      if (id === 'committed') git(cwd, 'commit', '-qm', 'work: committed');
      writeFileSync(join(queue, id, 'queue-state.json'), JSON.stringify({
        calls: [{ phase: 'implement', status: 'finished', tokens: 7 }], spentSeconds: 1, pendingResult,
      }));
      assert.notEqual(status(id), 'ready');
    }
    const committedHead = git(join(root, 'committed'), 'rev-parse', 'HEAD');
    const resumedCalls = [];
    const resumed = await runQueue(queue, async ({ spec, remainingSeconds }) => {
      resumedCalls.push(spec.id);
      assert.equal(readFileSync(join(spec.worktree, 'README.md'), 'utf8'), 'pending\n');
      assert.ok(remainingSeconds > 0 && remainingSeconds < 300);
      return { tokens: 8 };
    });
    assert.deepEqual(resumedCalls, ['pending']);
    assert.deepEqual(resumed.counts, { ready: 4 });
    assert.deepEqual(Object.fromEntries(resumed.tasks.map(task => [task.id, task.workerCalls])),
      { committed: 1, done: 1, pending: 2, returned: 1 });
    assert.equal(git(join(root, 'committed'), 'rev-parse', 'HEAD'), committedHead);
    assert.equal(status('pending'), 'ready');

    const late = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { readFileSync } from "node:fs";
      import { joinQueueLease } from LEASE_URL;
      joinQueueLease(JSON.parse(readFileSync(process.argv[1], "utf8")));
    `.replace('LEASE_URL', JSON.stringify(leaseModule)), leaseFile], { encoding: 'utf8' });
    assert.equal(late.status, 1);
    assert.match(late.stderr, /launched by a previous run/);

    // A new invocation reuses the candidate-bound receipts without calling a worker.
    const repeated = await runQueue(queue, async ({ spec }) => {
      resumedCalls.push(spec.id);
      throw new Error('Ready work must be skipped');
    });
    assert.deepEqual(repeated.counts, { ready: 4 });
    assert.deepEqual(resumedCalls, ['pending']);
  } finally {
    await killFixture(supervisor);
    await killFixture(orphan);
    rmSync(root, { recursive: true, force: true });
  }
});

test('prepares a batch and runs independent tasks before their dependent', async t => {
  const root = mkdtempSync(join(tmpdir(), 'snapflow-batch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Queue fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(repo, 'docs', 'measurements'), { recursive: true });
  for (const id of ['alpha', 'beta', 'after']) {
    writeFileSync(join(repo, 'docs', 'measurements', id + '.md'), 'Initial note\n');
  }
  git(repo, 'add', 'docs');
  git(repo, 'commit', '-qm', 'fixture base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/origin/main', base);
  const prepare = fileURLToPath(new URL('../prepare-task-queue.mjs', import.meta.url));
  const manifest = join(root, 'manifest.json');
  const task = (id, dependsOn = []) => ({
    id, dependsOn, goal: 'Write a synthetic result', level: 'quick', author: 'fixture',
    requirements: [{ id: 'result', text: 'Write the task id' }],
    criteria: [{ id: 'diff', requirement: 'result', kind: 'normal', check: 'diff', expected: 'A clean diff' }],
    scope: ['docs/measurements/' + id + '.md'], resources: [], dependencies: [],
    budget: { verificationSeconds: 20, verificationRuns: 2, workerSeconds: fixtureWorkerSeconds, tokens: 100, repairs: 0 },
  });
  const submit = (id, tasks, parent = root) => {
    writeFileSync(manifest, JSON.stringify({ id, base, tasks }));
    return spawnSync(process.execPath, [prepare, manifest, parent], { cwd: repo, encoding: 'utf8' });
  };

  for (const [id, tasks, expected] of [
    ['unknown', [task('alpha', ['absent'])], /unknown prerequisite absent/],
    ['cycle', [task('alpha', ['beta']), task('beta', ['alpha'])], /Dependency cycle/],
    ['duplicate', [task('alpha'), task('alpha')], /unique id/],
    ['bad-budget', [{ ...task('alpha'), budget: {} }], /workerSeconds/],
    ['bad-pin', [task('alpha'), { ...task('beta'), criteria: [] }], /beta: .*criterion/],
  ]) {
    const rejected = submit(id, tasks);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, expected);
    assert.equal(existsSync(join(root, 'batch-' + id)), false);
    assert.equal(git(repo, 'branch', '--list', 'queue/' + id + '/*'), '');
  }
  assert.match(submit('nested', [task('alpha')], repo).stderr, /outside Git repositories/);
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);

  const external = {
    ...task('alpha'), level: 'external',
    criteria: ['normal', 'failure', 'boundary'].map(kind =>
      ({ id: kind, kind, requirement: 'result', check: 'backend', expected: 'Approval gate holds' })),
  };
  writeFileSync(manifest, JSON.stringify({ id: 'launch', base, tasks: [external] }));
  const launched = spawnSync(process.execPath, [prepare, manifest, root, '--run'], {
    cwd: repo, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, CODEX_SESSION_BINARY: join(root, 'no-real-model') },
  });
  assert.equal(launched.status, 1, launched.error?.message ?? launched.stderr);
  assert.match(launched.stdout, /"queue":/, launched.stderr);
  const reportPath = join(root, 'batch-launch', 'queue', 'report.json');
  const launchedReport = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.deepEqual(launchedReport.counts, { 'approval-needed': 1 });
  assert.equal(launchedReport.tasks[0].workerCalls, 0);

  const batch = [task('after', ['alpha', 'beta']), task('alpha'), task('beta')];
  const result = submit('valid', batch);
  assert.equal(result.status, 0, result.stderr);
  const { queue, tasks } = JSON.parse(result.stdout);
  assert.equal(tasks.length, 3);
  for (const { id, branch, worktree } of tasks) {
    assert.equal(git(worktree, 'rev-parse', 'HEAD'), base);
    assert.equal(git(worktree, 'branch', '--show-current'), branch);
    assert.equal(existsSync(join(queue, 'task-' + id, 'pin.json')), true);
  }

  assert.equal(submit('valid', batch).status, 1);
  const started = [];
  const completed = new Set();
  let releasePair;
  const pair = new Promise(resolve => { releasePair = resolve; });
  const worker = async ({ spec }) => {
    started.push(spec.id);
    if (spec.id === 'after') {
      assert.deepEqual([...completed].sort(), ['alpha', 'beta']);
    } else {
      if (started.length === 2) releasePair();
      let timeout;
      try {
        await Promise.race([pair, new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Independent jobs did not overlap')), 5000);
        })]);
      } finally {
        clearTimeout(timeout);
      }
    }
    writeFileSync(join(spec.worktree, spec.scope[0]), spec.id + '\n');
    completed.add(spec.id);
    return { tokens: 1 };
  };

  const report = await runQueue(queue, worker, { concurrency: 2 });
  assert.deepEqual(report.counts, { ready: 3 });
  assert.deepEqual(started.slice(0, 2).sort(), ['alpha', 'beta']);
  assert.equal(started[2], 'after');
  const resumed = await runQueue(queue, worker, { concurrency: 2 });
  assert.deepEqual(resumed.counts, { ready: 3 });
  assert.equal(started.length, 3);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});
