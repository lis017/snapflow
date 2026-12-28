
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./dispatch-tasks.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'snapflow-dispatch-'));
const repo = join(root, 'repo');
const manifest = join(root, 'plan.json');
const git = (args, cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function commit(path, filename) {
  writeFileSync(join(path, filename), 'synthetic fixture\n');
  git(['add', '--', filename], path);
  git(['commit', '-m', 'Add ' + filename], path);
  return git(['rev-parse', 'HEAD'], path);
}

function invoke(mode, plan, expectedError) {
  writeFileSync(manifest, JSON.stringify(plan));
  const result = spawnSync(process.execPath, [cli, mode, manifest], { cwd: repo, encoding: 'utf8' });
  if (expectedError) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, expectedError);
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(JSON.parse(result.stdout).tasks.map((task) => [task.id, task]));
}

const task = (id, writes, requires = []) => ({ id, writes: [writes], requires, goal: id, acceptance: 'Fixture passes' });
const passed = (commit) => ({ status: 'passed', commit, evidence: 'Fixture checked' });
const failed = { status: 'failed', reason: 'Synthetic rejection' };

mkdirSync(repo);
git(['init', '-q']);
git(['config', 'user.name', 'Fixture']);
git(['config', 'user.email', 'fixture@example.invalid']);
git(['config', 'commit.gpgsign', 'false']);
const base = commit(repo, 'baseline.txt');
const provider = task('provider', 'contract.txt');
const independent = task('independent', 'help.txt');
const later = task('later', 'sample.txt');
const consumer = task('consumer', 'client.txt', ['provider']);
const combined = task('combined', 'both.txt', ['consumer', 'independent']);
const plan = { run: 'fixture', base, limit: 2, tasks: [provider, independent, consumer, later, combined] };

const bad = structuredClone(plan);
bad.tasks[1].writes = ['CONTRACT.TXT'];
invoke('assign', bad, /overlapping writes/);
bad.tasks[1].writes = ['../outside'];
invoke('assign', bad, /repository-relative/);
bad.tasks[1].writes = ['help.txt'];
bad.tasks[1].requires = ['missing'];
invoke('assign', bad, /unknown prerequisite/);
bad.tasks[0].requires = ['consumer'];
invoke('assign', bad, /Dependency cycle/);
assert.deepEqual(readdirSync(root).sort(), ['plan.json', 'repo']);
console.log('Invalid plans rejected before worktree creation');

const initial = invoke('assign', plan);
assert.equal(initial.provider.status, 'assigned');
assert.equal(initial.independent.status, 'assigned');
assert.notEqual(initial.provider.worktree, initial.independent.worktree);
assert.equal(git(['rev-parse', 'HEAD'], initial.provider.worktree), base);
assert.equal(git(['rev-parse', 'HEAD'], initial.independent.worktree), base);
assert.equal(initial.consumer.status, 'waiting');
assert.equal(initial.later.status, 'ready');
assert.equal(invoke('assign', plan).provider.status, 'active');
console.log('Two isolated assignments, capacity limit and re-entry');

provider.result = failed;
const rejected = invoke('assign', plan);
assert.deepEqual(rejected.consumer.blockedBy, ['provider']);
assert.equal(rejected.combined.status, 'blocked');
assert.equal(rejected.later.status, 'assigned');
assert.equal(rejected.independent.status, 'active');

const providerCommit = commit(initial.provider.worktree, 'contract.txt');
provider.result = passed(base);
invoke('check', plan, /clean worktree HEAD/);
provider.result = passed(providerCommit);
assert.equal(invoke('assign', plan).consumer.status, 'ready');
const independentCommit = commit(initial.independent.worktree, 'help.txt');
independent.result = passed(independentCommit);
later.result = passed(commit(rejected.later.worktree, 'outside.txt'));
invoke('assign', plan, /outside its write scope/);
const changedBase = { ...plan, base: later.result.commit };
invoke('assign', changedBase, /Batch base changed/);
later.result = failed;
const next = invoke('assign', plan);
assert.equal(next.consumer.status, 'assigned');
assert.equal(git(['rev-parse', 'HEAD'], next.consumer.worktree), providerCommit);
console.log('Failure isolation, recovery and candidate scope verification');

const consumerCommit = commit(next.consumer.worktree, 'client.txt');
consumer.result = passed(consumerCommit);
assert.equal(invoke('assign', plan).combined.status, 'needs-integration');
combined.start = consumerCommit;
invoke('assign', plan, /missing the base or a verified prerequisite/);
git(['switch', '-c', 'integration', consumerCommit]);
git(['merge', '--no-edit', independentCommit]);
combined.start = git(['rev-parse', 'HEAD']);
const final = invoke('assign', plan);
assert.equal(final.combined.status, 'assigned');
assert.equal(git(['rev-parse', 'HEAD'], final.combined.worktree), combined.start);
console.log('Combined task starts from a commit containing both accepted prerequisites');


provider.result = failed;
const extra = task('extra', 'extra.txt');
plan.tasks.push(extra);
const retracted = invoke('assign', plan);
assert.equal(retracted.consumer.status, 'blocked');
assert.equal(retracted.combined.status, 'blocked');
assert.equal(retracted.extra.status, 'assigned');
assert.equal(retracted.consumer.worktree, next.consumer.worktree);
console.log('Retracting an accepted dependency preserves worktrees and unrelated scheduling');
