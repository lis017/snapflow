import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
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

function integrate() {
  const [candidate, ...options] = process.argv.slice(2);
  const prerequisites = [];
  let verifyScript;
  if (!candidate || candidate.startsWith('-')) throw new Error(
    'Usage: node scripts/integrate-worktree.mjs CANDIDATE [--requires COMMIT]... [--verify SCRIPT]');
  for (let index = 0; index < options.length; index += 2) {
    const [flag, value] = options.slice(index, index + 2);
    if (!value || value.startsWith('-')) throw new Error(`missing value for ${flag}`);
    if (flag === '--requires') prerequisites.push(value);
    else if (flag === '--verify' && !verifyScript) verifyScript = value;
    else throw new Error(`unexpected option ${flag}`);
  }

  const root = git('rev-parse', '--show-toplevel');
  process.chdir(root);
  const branch = git('symbolic-ref', '--short', 'HEAD');
  if (!branch.startsWith('integrate/')) throw new Error('use a dedicated integrate/* branch');
  if (git('status', '--porcelain') || run('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status === 0) {
    throw new Error('integration worktree must be clean with no merge in progress');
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
    git('merge', '--no-ff', '--no-commit', revision);
    git('diff', '--cached', '--check');
    const expectedTree = git('write-tree');
    const validation = run(process.execPath, [resolve(root, verifyScript ?? 'scripts/verify.mjs')], { stdio: 'inherit' });
    if (validation.status !== 0) throw new Error('verification failed');
    git('diff', '--exit-code');
    if (git('write-tree') !== expectedTree || git('ls-files', '--others', '--exclude-standard')) {
      throw new Error('verification changed the integration worktree');
    }
    git('commit', '-m', `Merge candidate ${revision.slice(0, 12)} into ${branch}`);
  } catch (error) {
    if (run('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status === 0) {
      git('merge', '--abort');
    }
    if (git('rev-parse', 'HEAD') !== current || git('status', '--porcelain')) {
      throw new Error(`integration stopped; inspect the worktree: ${error.message}`);
    }
    throw error;
  }
  console.log(`Verified integration of ${revision}`);
}

try {
  integrate();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
