import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { approveBudget, runQueue } from '../run-task-queue.mjs';

const gate = fileURLToPath(new URL('../task-completion.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'snapflow-queue-replay-'));
const repo = join(root, 'repo');
const queue = join(root, 'queue');
mkdirSync(repo);
mkdirSync(queue);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
const rows = [
  ['origin', 'quick', [], ['web']],
  ['shared', 'quick', [], ['web']],
  ['repair', 'feature', ['origin'], []],
  ['resume', 'quick', [], []],
  ['waiting', 'external', [], []],
  ['depends', 'quick', ['waiting'], []],
];

const fixturePath = (name, level) => level === 'quick' ? 'docs/measurements/' + name + '.md' : name + '.mjs';
const fixtureText = (level, value) => level === 'quick' ? 'Fixture value: ' + value + '\n' : `export const value = ${value};\n`;

try {
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Queue fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  mkdirSync(join(repo, 'docs', 'measurements'), { recursive: true });
  for (const [name, level] of rows) writeFileSync(join(repo, fixturePath(name, level)), fixtureText(level, 1));
  writeFileSync(join(repo, 'quantity.test.mjs'), `import assert from 'node:assert/strict';
import { value } from './repair.mjs';
assert.ok(value > 0);`);
  mkdirSync(join(repo, 'scripts'));
  writeFileSync(join(repo, 'scripts', 'verify.mjs'), "await import('../quantity.test.mjs');\n");
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture base');
  const base = git(repo, 'rev-parse', 'HEAD');
  for (const [name, level, dependsOn, resources] of rows) {
    const dir = join(queue, name);
    const worktree = join(root, name);
    const kinds = level === 'quick' ? ['normal'] : ['normal', 'failure', 'boundary'];
    mkdirSync(dir);
    git(repo, 'worktree', 'add', '-q', '--detach', worktree, base);
    const spec = {
      id: name, goal: 'Update fixture quantity to two', worktree, base, level, author: 'implementer',
      requirements: [{ id: 'quantity', text: 'Write fixture value 2 to ' + fixturePath(name, level) }],
      criteria: kinds.map(kind => ({ id: kind, kind, requirement: 'quantity', check: level === 'quick' ? 'diff' : 'node-test', expected: kind })),
      scope: [fixturePath(name, level)], dependsOn, resources, dependencies: [],
      budget: { verificationSeconds: 20, verificationRuns: 3, workerSeconds: 90, tokens: 1000, repairs: name === 'repair' ? 2 : 1 },
    };
    writeFileSync(join(dir, 'task.json'), JSON.stringify(spec));
    const pinned = JSON.parse(execFileSync(process.execPath, [gate, 'pin', dir], { encoding: 'utf8', windowsHide: true }));
    assert.equal(pinned.status, 'queued');
  }

  const active = new Set();
  const invoked = [];
  let maxActive = 0;
  const worker = async ({ phase, spec, attempt, brief }) => {
    assert.ok(!['waiting', 'depends'].includes(spec.id));
    assert.ok(spec.id !== 'repair' || invoked.some(event => event === 'done:origin'));
    if (spec.resources.includes('web')) assert.ok(!active.has('origin') && !active.has('shared'), 'Shared web resource overlapped');
    active.add(spec.id);
    maxActive = Math.max(maxActive, active.size);
    invoked.push(phase + ':' + spec.id);
    try {
      await setTimeout(75);
      if (phase === 'review') {
        assert.ok(brief.verification.observations.every(row => row.status === 'passed'));
        return { tokens: 7, output: { criteria: brief.criteria.map(row => ({ id: row.id, passed: true, reason: 'Fixture test' })) } };
      }
      const value = spec.id === 'repair' && attempt === 1 ? -1 : 2;
      writeFileSync(join(spec.worktree, spec.scope[0]), fixtureText(spec.level, value));
      if (spec.id === 'resume' && attempt === 1) throw new Error('Simulated interruption after a worktree write');
      invoked.push('done:' + spec.id);
      return { tokens: 11 };
    } finally {
      active.delete(spec.id);
    }
  };

  const first = await runQueue(queue, worker, { concurrency: 3 });
  assert.deepEqual(Object.fromEntries(first.tasks.map(row => [row.id, row.status])),
    { depends: 'queued', origin: 'ready', repair: 'ready', resume: 'approval-needed', shared: 'ready', waiting: 'approval-needed' });
  assert.equal(first.tasks.find(task => task.id === 'repair').workerCalls, 3);
  assert.ok(maxActive > 1 && maxActive <= 3);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
  const firstCompleted = invoked.filter(value => value.startsWith('done:')).length;

  const integrationDir = join(root, 'integration');
  git(repo, 'worktree', 'add', '-qb', 'integrate/fixture', integrationDir, base);
  const paused = first.tasks.find(task => task.id === 'resume');
  assert.equal(paused.approval.reason, 'usage');
  assert.equal(paused.accountedTokens, 1000);
  approveBudget(queue, 'resume', paused.approval.id, { tokens: 2000, workerSeconds: 90, repairs: 1 });
  const second = await runQueue(queue, worker, { concurrency: 3, integrationDir });
  assert.deepEqual(Object.fromEntries(second.tasks.map(row => [row.id, row.status])),
    { depends: 'queued', origin: 'ready', repair: 'ready', resume: 'ready', shared: 'ready', waiting: 'approval-needed' });
  assert.equal(invoked.filter(value => value.startsWith('done:')).length - firstCompleted, 1);
  assert.equal(second.tasks.find(task => task.id === 'resume').tokens, null);
  assert.equal(second.integration.length, 4);
  assert.ok(second.integration.every(task => task.status === 'passed'));
  assert.equal(git(integrationDir, 'show', 'HEAD:' + fixturePath('resume', 'quick')), fixtureText('quick', 2).trim());
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);

  const mainAttempt = join(root, 'main-attempt');
  mkdirSync(mainAttempt);
  const pending = JSON.parse(readFileSync(join(queue, 'origin', 'task.json'), 'utf8'));
  writeFileSync(join(mainAttempt, 'task.json'), JSON.stringify({ ...pending, worktree: repo }));
  assert.throws(() => execFileSync(process.execPath, [gate, 'pin', mainAttempt], { encoding: 'utf8', windowsHide: true }),
    error => JSON.parse(error.stdout).reason.includes('dedicated task branch'));
  assert.ok(!existsSync(join(mainAttempt, 'pin.json')));

  const reviewPath = join(queue, 'repair', 'review.json');
  rmSync(reviewPath);
  const stale = await runQueue(queue, async ({ phase, spec, brief }) => {
    assert.equal(phase, 'review');
    assert.equal(spec.id, 'repair');
    writeFileSync(join(spec.worktree, 'repair.mjs'), 'export const value = 3;\n');
    git(spec.worktree, 'commit', '-qam', 'candidate changed during review');
    return { tokens: 7, output: { criteria: brief.criteria.map(row => ({ id: row.id, passed: true, reason: 'Old fixture review' })) } };
  });
  assert.equal(stale.tasks.find(task => task.id === 'repair').status, 'blocked');
  assert.ok(!existsSync(reviewPath));
  console.log(JSON.stringify({ case: 'checkpointed-queue', jobs: rows.length, maxActive,
    mainPinBlocked: true, staleReviewBlocked: true, first, second }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
