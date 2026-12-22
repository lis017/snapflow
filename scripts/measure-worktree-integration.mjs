import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2];
if (process.argv.length !== 3 || !['baseline', 'guarded'].includes(mode)) {
  throw new Error('Usage: node scripts/measure-worktree-integration.mjs baseline|guarded');
}

const integration = fileURLToPath(new URL('./integrate-worktree.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'snapflow-worktree-replay-'));

function run(cwd, command, ...args) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

function git(cwd, ...args) {
  const result = run(cwd, 'git', ...args);
  if (result.status !== 0) throw new Error(`git ${args[0]}: ${result.stderr}`);
  return result.stdout;
}

function write(cwd, name, content) {
  writeFileSync(join(cwd, name), content);
}

function commit(cwd, subject) {
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', subject);
  return git(cwd, 'rev-parse', 'HEAD');
}

try {
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'SnapFlow replay');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'config', 'core.autocrlf', 'false');
  write(root, 'status.mjs', 'export const status = "open";\n');
  write(root, 'consumer.mjs', 'export const response = { status: "open" };\n');
  write(root, 'verify.mjs', `import { status } from './status.mjs';
import { response } from './consumer.mjs';
if (!response.enabled || response.status !== status) process.exitCode = 1;
`);
  const base = commit(root, 'test: seed shared status contract');

  for (let trial = 1; trial <= 3; trial++) {
    const provider = join(root, `provider-${trial}`);
    const consumer = join(root, `consumer-${trial}`);
    const target = join(root, `target-${trial}`);
    git(root, 'worktree', 'add', '-qb', `task/provider-${trial}`, provider, base);
    git(root, 'worktree', 'add', '-qb', `task/consumer-${trial}`, consumer, base);
    git(root, 'worktree', 'add', '-qb', `integrate/replay-${trial}`, target, base);

    write(provider, 'status.mjs', 'export const status = "active";\n');
    const prerequisite = commit(provider, 'feat: change the shared status contract');
    write(consumer, 'consumer.mjs', 'export const response = { enabled: true, status: "open" };\n');
    const stale = commit(consumer, 'feat: expose enabled status');
    if (run(consumer, process.execPath, 'verify.mjs').status !== 0) {
      throw new Error('Stale branch must pass its isolated check');
    }
    git(target, 'merge', '--no-ff', '--no-edit', prerequisite);
    const beforeCandidate = git(target, 'rev-parse', 'HEAD');

    const staleAttempt = mode === 'baseline'
      ? run(target, 'git', 'merge', '--no-ff', '--no-edit', stale)
      : run(target, process.execPath, integration, stale, '--requires', prerequisite, '--verify', 'verify.mjs');
    const staleAccepted = staleAttempt.status === 0;
    const staleMerged = git(target, 'rev-parse', 'HEAD') !== beforeCandidate;
    if (mode === 'baseline' && !staleAccepted) throw new Error('Expected clean textual merge');
    if (mode === 'guarded' && !staleAttempt.stderr.includes('missing prerequisite')) {
      throw new Error('Expected prerequisite rejection, not an environment error');
    }
    const failedAfterMerge = staleMerged && run(target, process.execPath, 'verify.mjs').status !== 0;

    git(consumer, 'merge', '--no-ff', '--no-edit', prerequisite);
    if (mode === 'guarded') {
      const dependencyOnly = git(consumer, 'rev-parse', 'HEAD');
      const rejected = run(target, process.execPath, integration, dependencyOnly,
        '--requires', prerequisite, '--verify', 'verify.mjs');
      if (!rejected.stderr.includes('verification failed')
        || git(target, 'rev-parse', 'HEAD') !== beforeCandidate
        || git(target, 'status', '--porcelain') !== '') {
        throw new Error('Guard failed to restore the clean integration checkout');
      }
    }

    write(consumer, 'consumer.mjs', `import { status } from './status.mjs';
export const response = { enabled: true, status };
`);
    const fixed = commit(consumer, 'fix: consume the shared contract');
    const final = mode === 'baseline'
      ? run(target, 'git', 'merge', '--no-ff', '--no-edit', fixed)
      : run(target, process.execPath, integration, fixed, '--requires', prerequisite, '--verify', 'verify.mjs');
    const finalPassed = final.status === 0 && run(target, process.execPath, 'verify.mjs').status === 0;
    if (!finalPassed || staleMerged !== (mode === 'baseline') || failedAfterMerge !== staleMerged
      || git(root, 'rev-parse', 'HEAD') !== base) {
      throw new Error(`Replay assertions failed in trial ${trial}: ${final.stderr}`);
    }
    console.log(JSON.stringify({
      mode, trial, staleBranchPassedIsolatedCheck: true, staleMerged,
      failedAfterMerge, failedPrerequisiteBlocked: mode === 'guarded' && !staleAccepted,
      rollbackChecked: mode === 'guarded', finalPassed, mainUnchanged: true,
    }));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
