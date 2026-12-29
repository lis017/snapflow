import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runQueue } from '../run-task-queue.mjs';

const gate = fileURLToPath(new URL('../task-completion.mjs', import.meta.url));
const reminder = 'backend/src/main/java/com/aiworkscheduler/reminder/ReminderDelivery.java';
const registration = 'frontend/src/ExtractionForm.tsx';
const permission = 'backend/src/main/java/com/aiworkscheduler/account/AccountPrincipal.java';
const workflow = '.github/workflows/verify.yml';
const style = 'ops-vue/src/style.css';
const docs = 'README.md';
const instructions = 'docs/measurements/AGENTS.md';
const scenarios = [
  ['doc', undefined, [docs], 'ready', 'quick'],
  ['style', 'auto', [style], 'ready', 'quick'],
  ['style-check-failed', 'auto', [style], 'blocked', 'quick'],
  ['reminder', 'quick', [reminder], 'review-needed', 'feature'],
  ['reminder-with-registration-check', 'auto', [reminder], 'review-needed', 'feature'],
  ['registration', 'auto', [registration], 'review-needed', 'feature'],
  ['registration-failure', 'auto', [registration], 'blocked', 'feature'],
  ['registration-with-reminder', 'auto', [registration, reminder], 'review-needed', 'feature'],
  ['permission', 'auto', [permission], 'review-needed', 'feature'],
  ['mixed', 'auto', [docs, reminder], 'review-needed', 'feature'],
  ['unknown', 'auto', [workflow], 'review-needed', 'feature'],
  ['instructions', 'auto', [instructions], 'blocked', undefined],
  ['removed', 'auto', [docs], 'review-needed', 'feature'],
  ['mode-change', 'auto', [docs], 'review-needed', 'feature'],
  ['whitespace', 'auto', [docs], 'blocked', 'quick'],
];

test('routes the committed change and preserves SHA-bound independent review', async t => {
  const root = mkdtempSync(join(tmpdir(), 'snapflow-risk-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  const put = (cwd, path, value) => {
    const name = join(cwd, path);
    mkdirSync(dirname(name), { recursive: true });
    writeFileSync(name, value);
  };
  const assess = (action, dir) => {
    const run = spawnSync(process.execPath, [gate, action, dir], { encoding: 'utf8', windowsHide: true });
    assert.ok([0, 1].includes(run.status), run.stderr);
    return JSON.parse(run.stdout);
  };

  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Risk fixture');
  git(repo, 'config', 'user.email', 'risk@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.autocrlf', 'false');
  // The mode-change case sets the executable bit in the index on both platforms.
  git(repo, 'config', 'core.filemode', 'false');
  for (const path of [docs, style, reminder, registration, permission, workflow, instructions]) put(repo, path, 'initial fixture\n');
  put(repo, 'smoke.test.mjs', `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
test('the documentation update has the exact text and a single final newline', () => {
  let text;
  try {
    text = readFileSync('README.md', 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return;
  }
  if (text.trim() === 'updated fixture') {
    assert.equal(text.trim(), 'updated fixture');
    assert.ok(!text.includes('initial fixture'));
    assert.equal(text, 'updated fixture\n');
  }
});
`);
  put(repo, 'scripts/verify.mjs', `
import { readFileSync } from 'node:fs';
if (process.argv[2] === '--registration-review'
    && readFileSync('frontend/src/ExtractionForm.tsx', 'utf8').trim() === 'broken registration') {
  process.exitCode = 1;
}
`);
  // Record selection without installing browsers in each fixture worktree.
  put(repo, 'ops-vue/.gitignore', '/node_modules/\n');
  put(repo, 'frontend/scripts/vue-activity.mjs', 'process.exit(0);\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');

  const create = (id, level, scope, check = 'node-test', kinds = ['normal', 'failure', 'boundary']) => {
    const worktree = join(root, id);
    const taskDir = join(root, 'queue-' + id, id);
    mkdirSync(taskDir, { recursive: true });
    git(repo, 'worktree', 'add', '-q', '--detach', worktree, base);
    put(taskDir, 'task.json', JSON.stringify({
      id, goal: 'Update the risk fixture', level, scope, worktree, base, author: 'implementation',
      requirements: [{ id: 'change', text: 'The committed update is present' }],
      criteria: kinds.map(kind => ({ id: kind, kind, check, requirement: 'change', expected: kind })),
      dependencies: [], resources: [],
      budget: { verificationSeconds: 30, verificationRuns: 1, workerSeconds: 120, tokens: 300000, repairs: 0 },
    }));
    return { worktree, taskDir };
  };

  for (const [id, level, paths, status, effective] of scenarios) {
    const explicitRegistration = id === 'reminder-with-registration-check';
    const { worktree, taskDir } = create(id, level, paths, explicitRegistration ? 'registration' : 'node-test');
    assert.equal(assess('pin', taskDir).status, 'queued', id);
    if (id === 'removed') git(worktree, 'rm', docs);
    else if (id === 'mode-change') git(worktree, 'update-index', '--chmod=+x', docs);
    else {
      const update = id === 'whitespace' ? 'trailing whitespace \n'
        : id === 'registration-failure' ? 'broken registration\n' : 'updated fixture\n';
      for (const path of paths) put(worktree, path, update);
      git(worktree, 'add', '--', ...paths);
    }
    if (paths.includes(style)) {
      put(worktree, 'ops-vue/node_modules/vite/bin/vite.js', id === 'style-check-failed' ? 'process.exit(1);\n' : 'process.exit(0);\n');
    }
    git(worktree, 'commit', '-qm', id);
    const result = assess('verify', taskDir);
    assert.equal(result.status, status, id + ': ' + result.reason);
    assert.equal(result.level, effective, id);
    if (paths.includes(registration) || paths.includes(reminder) || paths.includes(permission)) {
      const receipt = JSON.parse(readFileSync(join(taskDir, 'verification.json'), 'utf8'));
      const required = paths.includes(registration) ? 'registration' : 'backend';
      const expected = explicitRegistration ? ['diff', 'registration'] : ['diff', 'node-test', required];
      assert.deepEqual(receipt.observations.map(row => row.name), expected, id);
      assert.equal(receipt.observations.at(-1).status,
        id === 'registration-failure' ? 'failed' : 'passed', id);
    }
    if (paths.includes(style)) {
      const receipt = JSON.parse(readFileSync(join(taskDir, 'verification.json'), 'utf8'));
      const names = receipt.observations.map(row => row.name);
      assert.deepEqual(names, id === 'style-check-failed' ? ['diff', 'node-test', 'vue-build']
        : ['diff', 'node-test', 'vue-build', 'vue-activity']);
    }
  }

  const mislabeled = create('quick-without-criteria', 'quick', [reminder], 'diff', ['normal']);
  assert.match(assess('pin', mislabeled.taskDir).reason, /Independent review requires executable/);

  // Compare two policies on the exact same prepared candidate and machine checks.
  const candidate = git(join(root, 'doc'), 'rev-parse', 'HEAD');
  const live = process.env.SNAPFLOW_RISK_REVIEW_LIVE === '1';
  const variants = live || process.env.SNAPFLOW_RISK_BENCHMARK === '1'
    ? ['feature', 'auto', 'auto', 'feature', 'feature', 'auto'] : ['feature', 'auto'];
  for (const [index, level] of variants.entries()) {
    const { worktree, taskDir } = create('compare-' + index, level, [docs]);
    const manifest = join(taskDir, 'task.json');
    const spec = JSON.parse(readFileSync(manifest, 'utf8'));
    spec.requirements[0].text = 'Replace the README placeholder with the line updated fixture';
    const expected = {
      normal: 'The README displays the text updated fixture',
      failure: 'The README no longer contains initial fixture',
      boundary: 'The README has exactly one line and one final newline',
    };
    for (const criterion of spec.criteria) criterion.expected = expected[criterion.kind];
    writeFileSync(manifest, JSON.stringify(spec));
    assert.equal(assess('pin', taskDir).status, 'queued');
    git(worktree, 'checkout', '-q', '--detach', candidate);
    const fixtureReview = async ({ phase, brief }) => {
      assert.equal(phase, 'review');
      assert.equal(brief.verification.head, candidate);
      return { tokens: 7, output: { policyFindings: [], criteria: brief.criteria.map(row => ({ id: row.id, reason: 'Fixture', passed: true })) } };
    };
    const report = await runQueue(dirname(taskDir), live ? undefined : fixtureReview, { concurrency: 1 });
    const [row] = report.tasks;
    const reviewCalls = level === 'feature' ? 1 : 0;
    t.diagnostic(JSON.stringify({ level, candidate, status: row.status, reviewCalls: row.reviewCalls,
      elapsedMs: report.elapsedMs, reviewTokens: row.reviewCalls === 0 ? 0 : live && row.workerCalls === row.reviewCalls ? row.tokens : null,
      manualActionsDuringReplay: 0 }));
    assert.equal(row.status, 'ready', JSON.stringify(row));
    assert.equal(row.reviewCalls, reviewCalls);
    const result = assess('status', taskDir);
    assert.equal(result.head, candidate);
  }
});
