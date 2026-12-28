import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2];
assert.ok(['baseline', 'guarded'].includes(mode), 'Use baseline or guarded');
const tool = fileURLToPath(new URL('../task-completion.mjs', import.meta.url));
const start = performance.now();
const temporary = mkdtempSync(join(tmpdir(), 'snapflow-task-gate-'));
const repo = join(temporary, 'repo');
const home = join(temporary, 'codex');
const queue = join(temporary, 'tasks');
for (const directory of [repo, home, queue]) mkdirSync(directory);
const env = { ...process.env, CODEX_HOME: home };
const write = (directory, path, value) => writeFileSync(join(directory, path), value);
const json = (directory, path, value) => write(directory, path, JSON.stringify(value));
const read = (directory, path) => JSON.parse(readFileSync(join(directory, path), 'utf8'));

function command(directory, program, args, allowed = [0]) {
  const call = spawnSync(program, args, { cwd: directory, env, encoding: 'utf8', windowsHide: true });
  assert.ok(allowed.includes(call.status), `${program} ${args[0]}: ${call.error ?? call.stderr}\n${call.stdout}`);
  return call;
}

const git = (directory, ...args) => command(directory, 'git', args).stdout.trim();
const gate = (action, directory) => command(repo, process.execPath, [tool, action, directory], [0, 1]);
const cases = [
  ['quick', 'quick', 'ready'],
  ['feature', 'feature', 'ready'],
  ['deep', 'deep', 'ready'],
  ['defect', 'feature', 'repair-needed'],
  ['external', 'external', 'approval-needed'],
  ['scope', 'quick', 'blocked'],
  ['stale', 'quick', 'verification-needed'],
  ['review-missing', 'feature', 'review-needed'],
  ['review-author', 'feature', 'review-needed'],
  ['policy-drift', 'quick', 'blocked'],
  ['missing-baseline', 'deep', 'blocked'],
  ['unmapped-request', 'feature', 'blocked'],
  ['review-rejected', 'feature', 'repair-needed'],
  ['retry-exhausted', 'feature', 'blocked'],
  ['measurement-missing', 'deep', 'review-needed'],
];

try {
  write(home, 'AGENTS.md', 'Common fixture policy\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Harness fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  write(repo, 'AGENTS.md', 'Use the fixture tests\n');
  mkdirSync(join(repo, 'docs', 'measurements'), { recursive: true });
  write(repo, 'docs/measurements/quick.md', 'Initial note\n');
  write(repo, 'value.mjs', 'export const value = 1;\n');
  const baseline = { metric: 'fixture-repeat-count', environment: 'node-fixture', runs: 3, values: [4, 4, 4], evidence: 'baseline.json' };
  const measurement = { ...baseline, values: [2, 2, 2], evidence: 'after.json' };
  json(repo, 'baseline.json', baseline);
  write(repo, 'value.test.mjs', `import assert from 'node:assert/strict';
import { value } from './value.mjs';
assert.ok(value > 0, 'A stored quantity must be positive');
`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'fixture base');
  const base = git(repo, 'rev-parse', 'HEAD');
  for (const [id, level, expected] of cases) {
    const worktree = join(temporary, id);
    const task = join(queue, id);
    mkdirSync(task);
    git(repo, 'worktree', 'add', '-q', '--detach', worktree, base);
    const file = level === 'quick' ? 'docs/measurements/quick.md' : 'value.mjs';
    const checks = level === 'quick' ? ['diff'] : ['node-test'];
    const kinds = level === 'quick' ? ['normal'] : ['normal', 'failure', 'boundary'];
    const spec = {
      id, goal: 'Verify quantity behavior', worktree, base, level, author: 'implementer',
      requirements: [{ id: 'quantity', text: 'Stored quantities stay positive' }],
      criteria: kinds.map(kind => ({ id: kind, kind, requirement: 'quantity', check: checks[0], expected: kind })),
      scope: level === 'deep' ? [file, 'after.json'] : [file], dependencies: [], resources: [],
      budget: { verificationSeconds: 20, verificationRuns: id === 'retry-exhausted' ? 1 : 3 },
      ...(level === 'deep' && id !== 'missing-baseline' ? {
        baseline,
      } : {}),
    };
    if (id === 'unmapped-request') spec.requirements.push({ id: 'second', text: 'Keep the second requirement' });
    json(task, 'task.json', spec);
    if (mode === 'guarded') gate('pin', task);
    write(worktree, file, level === 'quick' ? 'Updated note\n'
      : `export const value = ${['defect', 'retry-exhausted'].includes(id) ? -1 : 2};\n`);
    if (id === 'deep') json(worktree, 'after.json', measurement);
    if (id === 'scope') write(worktree, 'value.test.mjs', '// unrelated change\n');
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-qm', id);
    let actual;
    if (mode === 'baseline') {
      const checked = command(worktree, 'git', ['diff', '--check', base, 'HEAD']);
      actual = checked.status === 0 ? 'ready' : 'repair-needed';
    } else {
      if (id === 'policy-drift') write(home, 'AGENTS.md', 'Updated fixture policy\n');
      gate('verify', task);
      if (id === 'policy-drift') write(home, 'AGENTS.md', 'Common fixture policy\n');
      if (id === 'stale') {
        write(worktree, file, 'Updated again\n');
        git(worktree, 'commit', '-qam', 'changed after verification');
      }
      if (['feature', 'deep', 'review-author', 'review-rejected', 'measurement-missing'].includes(id)) {
        const receipt = read(task, 'verification.json');
        json(task, 'review.json', {
          binding: receipt.binding, reviewer: id === 'review-author' ? 'implementer' : 'reviewer',
          criteria: spec.criteria.map(c => ({ id: c.id, passed: id !== 'review-rejected', reason: 'Fixture check' })),
          ...(id === 'deep' ? { measurement } : {}),
        });
      }
      if (id === 'retry-exhausted') gate('verify', task);
      if (id === 'policy-drift') write(home, 'AGENTS.md', 'Updated fixture policy\n');
      actual = JSON.parse(gate('status', task).stdout).status;
      if (id === 'policy-drift') write(home, 'AGENTS.md', 'Common fixture policy\n');
      assert.equal(actual, expected, id);
    }
    console.log(JSON.stringify({ mode, case: id, level, expected, actual,
      incorrectReady: actual === 'ready' && expected !== 'ready' }));
  }
  if (mode === 'guarded') {
    const board = JSON.parse(gate('batch', queue).stdout);
    assert.equal(board.tasks.length, cases.length);
    assert.equal(board.tasks.filter(row => row.status === 'ready').length, 3);
  }
  console.log(JSON.stringify({ mode, caseCount: cases.length, wallMs: Math.round(performance.now() - start) }));
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
