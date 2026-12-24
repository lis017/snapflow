import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runQueue } from '../run-task-queue.mjs';

const gate = fileURLToPath(new URL('../task-completion.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'snapflow-live-queue-'));
const repo = join(root, 'repo');
const queue = join(root, 'queue');
mkdirSync(repo);
mkdirSync(queue);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
const put = (path, contents) => writeFileSync(join(repo, path), contents);
const tasks = [
  { id: 'short-doc', level: 'auto', file: 'README.md', check: 'diff',
    task: 'Replace the single placeholder line in README.md with exactly: Run node --test before integration.',
    cases: [['normal', 'The exact instruction replaces the placeholder']] },
  { id: 'validate-slots', level: 'feature', file: 'slots.mjs', check: 'node-test',
    task: 'Implement normalizeSlots(input) in slots.mjs. Return an integer for simple ASCII decimal digit strings from 1 through 12 inclusive, including leading zeros. Return null for anything else. Preserve the export and change only slots.mjs.',
    cases: [['normal', '03 is 3'], ['failure', 'Empty, spaces, exponent and non-string input return null'],
      ['boundary', '1 and 12 are accepted; 0 and 13 return null']] },
];
const tokenBudget = Number(process.argv[2] ?? '300000');
assert.ok(Number.isSafeInteger(tokenBudget) && tokenBudget > 0);

try {
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Queue fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  put('README.md', 'TODO\n');
  put('slots.mjs', 'export const normalizeSlots = input => Number(input);\n');
  put('slots.test.mjs', `import assert from 'node:assert/strict';
import { normalizeSlots } from './slots.mjs';
assert.equal(normalizeSlots('03'), 3);
for (const bad of ['', ' ', '1e1', '2.0', '+2', 2, null, '0', '13']) assert.equal(normalizeSlots(bad), null);
assert.equal(normalizeSlots('1'), 1);
assert.equal(normalizeSlots('12'), 12);
`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture base');
  const base = git(repo, 'rev-parse', 'HEAD');
  for (const task of tasks) {
    const worktree = join(root, task.id);
    const dir = join(queue, task.id);
    mkdirSync(dir);
    git(repo, 'worktree', 'add', '-q', '--detach', worktree, base);
    writeFileSync(join(dir, 'task.json'), JSON.stringify({
      id: task.id, goal: task.task, worktree, base, level: task.level, author: 'queue-implementer',
      requirements: [{ id: 'request', text: task.task }],
      criteria: task.cases.map(([kind, expected]) => ({ id: kind, kind, requirement: 'request', expected, check: task.check })),
      scope: [task.file], resources: [], dependencies: [],
      budget: { verificationSeconds: 30, verificationRuns: 2, workerSeconds: 150, tokens: tokenBudget, repairs: 1 },
    }));
    execFileSync(process.execPath, [gate, 'pin', dir], { encoding: 'utf8', windowsHide: true });
  }
  const result = await runQueue(queue, undefined, { concurrency: 2, runSeconds: 240 });
  console.log(JSON.stringify({ case: 'live-codex-queue', tokenBudget, ...result }));
  assert.ok(result.tasks.every(task => task.status === 'ready'));
  assert.equal(git(join(root, 'short-doc'), 'show', 'HEAD:README.md'), 'Run node --test before integration.');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
} finally {
  rmSync(root, { recursive: true, force: true });
}
