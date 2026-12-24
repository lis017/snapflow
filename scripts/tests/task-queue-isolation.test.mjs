import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runQueue } from '../run-task-queue.mjs';

const gate = fileURLToPath(new URL('../task-completion.mjs', import.meta.url));
const runner = new URL('../run-task-queue.mjs', import.meta.url).href;
const cases = [
  { file: 'task.json', contents: '{' },
  { file: 'queue-state.json', contents: '{' },
  { file: 'queue-state.json', contents: '{"calls":null,"spentSeconds":0}' },
  { file: 'queue-state.json', contents: '{"calls":[],"spentSeconds":3,"reservedThroughSeconds":2}' },
];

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
          budget: { verificationSeconds: 20, verificationRuns: 2, workerSeconds: 30, tokens: 100, repairs: 0 },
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
      assert.equal(existsSync(join(queue, 'run.lock')), false);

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
      budget: { verificationSeconds: 20, verificationRuns: 2, workerSeconds: 30, tokens: 100, repairs: 1 },
    }));
    execFileSync(process.execPath, [gate, 'pin', task]);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { runQueue } from ${JSON.stringify(runner)};
      await runQueue(process.argv[1], async () => process.exit(86));
    `, queue], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(child.status, 86, child.stderr);
    // This fixture worker runs inside the exited supervisor, so no process can still own the lock.
    rmSync(join(queue, 'run.lock'));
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
  const prepare = fileURLToPath(new URL('../prepare-task-queue.mjs', import.meta.url));
  const manifest = join(root, 'manifest.json');
  const task = (id, dependsOn = []) => ({
    id, dependsOn, goal: 'Write a synthetic result', level: 'quick', author: 'fixture',
    requirements: [{ id: 'result', text: 'Write the task id' }],
    criteria: [{ id: 'diff', requirement: 'result', kind: 'normal', check: 'diff', expected: 'A clean diff' }],
    scope: ['docs/measurements/' + id + '.md'], resources: [], dependencies: [],
    budget: { verificationSeconds: 20, verificationRuns: 2, workerSeconds: 30, tokens: 100, repairs: 0 },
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
