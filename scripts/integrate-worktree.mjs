import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { runStage } from './stage-process.mjs';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 10000, ...options });
  if (result.error?.code === 'ETIMEDOUT' || result.signal) {
    throw new IntegrationUnconfirmed('Git command stopped; inspect hook processes and the integration worktree');
  }
  if (result.error) throw result.error;
  return result;
}

function git(...args) {
  const result = run('git', args);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
  return result.stdout.trim();
}

function ref(value) {
  return git('rev-parse', '--verify', '--end-of-options', `${value}^{commit}`);
}

function contains(ancestor, descendant) {
  const result = run('git', ['merge-base', '--is-ancestor', ancestor, descendant]);
  if (result.status > 1 || result.status === null) throw new Error(result.stderr.trim() || 'ancestry check failed');
  return result.status === 0;
}

class IntegrationUnconfirmed extends Error {}

async function integrate() {
  const [candidate, ...options] = process.argv.slice(2);
  const prerequisites = [];
  let verifyScript;
  let verifySeconds;
  if (!candidate || candidate.startsWith('-')) throw new Error(
    'Usage: node scripts/integrate-worktree.mjs CANDIDATE [--requires COMMIT]... [--verify SCRIPT] [--verify-seconds SECONDS]');
  for (let index = 0; index < options.length; index += 2) {
    const [flag, value] = options.slice(index, index + 2);
    if (!value || value.startsWith('-')) throw new Error(`missing value for ${flag}`);
    if (flag === '--requires') prerequisites.push(value);
    else if (flag === '--verify' && !verifyScript) verifyScript = value;
    else if (flag === '--verify-seconds' && verifySeconds === undefined
      && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 3600) verifySeconds = Number(value);
    else throw new Error(`unexpected option ${flag}`);
  }

  const root = git('rev-parse', '--show-toplevel');
  process.chdir(root);
  const branch = git('symbolic-ref', '--short', 'HEAD');
  if (!branch.startsWith('integrate/')) throw new Error('use a dedicated integrate/* branch');
  const marker = git('rev-parse', '--path-format=absolute', '--git-path', 'snapflow-integration-pending');
  if (existsSync(marker)) throw new IntegrationUnconfirmed('Integration is locked; inspect the verifier, HEAD and worktree');
  if (git('status', '--porcelain') || run('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status !== 1) {
    throw new IntegrationUnconfirmed('integration worktree must be clean with no merge in progress');
  }

  const current = ref('HEAD');
  const revision = ref(candidate);
  for (const value of prerequisites) {
    const required = ref(value);
    if (!contains(required, revision) || !contains(required, current)) {
      throw new Error(`missing prerequisite ${required} in candidate or integration HEAD`);
    }
  }
  if (contains(revision, current)) {
    console.log(`Already integrated: ${revision}`);
    return;
  }

  try {
    writeFileSync(marker, current + '\n', { flag: 'wx' });
  } catch {
    throw new IntegrationUnconfirmed('Integration is locked; inspect the verifier, HEAD and worktree before clearing the marker');
  }
  try {
    if (ref('HEAD') !== current || git('status', '--porcelain')) {
      throw new IntegrationUnconfirmed('Integration checkout changed while acquiring its marker');
    }
    git('merge', '--no-ff', '--no-commit', revision);
    git('diff', '--cached', '--check');
    const expectedTree = git('write-tree');
    const batchRemaining = Number(process.env.SNAPFLOW_INTEGRATE_UNTIL ?? Infinity) - Date.now();
    const timeout = Math.min((verifySeconds ?? 900) * 1000, batchRemaining);
    if (timeout <= 0) throw new Error('integration batch deadline reached');
    const validation = await runStage(process.execPath, [resolve(root, verifyScript ?? 'scripts/verify.mjs')],
      { forwardOutput: true }, timeout);
    if (validation.cleanupFailed) {
      const ending = validation.timedOut ? 'timed out' : 'stopped';
      throw new IntegrationUnconfirmed('Integration verification ' + ending + '; verifier cleanup unconfirmed');
    }
    if (validation.timedOut) throw new Error('integration verification timed out');
    if (validation.status !== 0) throw new Error('verification failed');
    git('diff', '--exit-code');
    if (git('write-tree') !== expectedTree || git('ls-files', '--others', '--exclude-standard')) {
      throw new Error('verification changed the integration worktree');
    }
    git('commit', '-m', `Merge candidate ${revision.slice(0, 12)} into ${branch}`);
  } catch (error) {
    if (error instanceof IntegrationUnconfirmed) throw error;
    try {
      const merge = run('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
      if (merge.status === 0) git('merge', '--abort');
      else if (merge.status !== 1) throw new Error('Could not check MERGE_HEAD');
      if (ref('HEAD') !== current || git('status', '--porcelain')
        || run('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status !== 1) {
        throw new Error('Rollback could not be verified');
      }
      rmSync(marker);
    } catch {
      throw new IntegrationUnconfirmed('Integration recovery unconfirmed; inspect HEAD, MERGE_HEAD and the worktree');
    }
    throw error;
  }
  try {
    rmSync(marker);
  } catch {
    throw new IntegrationUnconfirmed('Integration committed but its marker could not be cleared');
  }
  console.log(`Verified integration of ${revision}`);
}

try {
  await integrate();
} catch (error) {
  console.error(error.message);
  process.exitCode = error instanceof IntegrationUnconfirmed ? 2 : 1;
}
