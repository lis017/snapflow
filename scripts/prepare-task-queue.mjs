import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateWorkerBudget } from './run-task-queue.mjs';

const gate = fileURLToPath(new URL('./task-completion.mjs', import.meta.url));
const idPattern = /^[a-z][a-z0-9-]{0,63}$/;
const shaPattern = /^[0-9a-f]{40}$/;

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
}

function validateBatch(batch) {
  if (typeof batch?.id !== 'string' || !idPattern.test(batch.id)
    || typeof batch.base !== 'string' || !shaPattern.test(batch.base)
    || !Array.isArray(batch.tasks) || !batch.tasks.length) {
    throw new Error('Specify a batch id, a full base commit SHA and a nonempty tasks array');
  }

  const dependencies = new Map();
  for (const task of batch.tasks) {
    if (typeof task?.id !== 'string' || !idPattern.test(task.id) || dependencies.has(task.id)) {
      throw new Error('Every task must have a valid, unique id');
    }
    const prerequisites = task.dependsOn ?? [];
    if (!Array.isArray(prerequisites) || prerequisites.some(id => typeof id !== 'string' || !idPattern.test(id))
      || new Set(prerequisites).size !== prerequisites.length) {
      throw new Error(`Invalid dependsOn for ${task.id}`);
    }
    if (Object.hasOwn(task, 'worktree') || Object.hasOwn(task, 'base')) {
      throw new Error(`${task.id}: worktree and base are assigned by the batch`);
    }
    if (task.level !== 'external') {
      try {
        validateWorkerBudget(task.budget ?? undefined);
      } catch (error) {
        throw new Error(task.id + ': ' + error.message);
      }
    }
    dependencies.set(task.id, prerequisites);
  }

  for (const [id, prerequisites] of dependencies) {
    for (const prerequisite of prerequisites) {
      if (!dependencies.has(prerequisite)) throw new Error(`${id}: unknown prerequisite ${prerequisite}`);
    }
  }

  const remaining = new Set(dependencies.keys());
  while (remaining.size) {
    const runnable = [...remaining].filter(id => dependencies.get(id).every(prerequisite => !remaining.has(prerequisite)));
    if (!runnable.length) throw new Error(`Dependency cycle prevents scheduling: ${[...remaining].join(', ')}`);
    for (const id of runnable) remaining.delete(id);
  }
}

function pin(directory) {
  const result = spawnSync(process.execPath, [gate, 'pin', directory], { encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  const receipt = JSON.parse(result.stdout);
  if (result.status !== 0 || receipt.status !== 'queued') {
    throw new Error(receipt.reason ?? 'Task pin failed');
  }
}

function prepareBatch(manifest, outputParent) {
  const batch = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/u, ''));
  validateBatch(batch);
  const repo = realpathSync.native(git(process.cwd(), 'rev-parse', '--show-toplevel'));
  if (git(repo, 'cat-file', '-t', batch.base) !== 'commit') throw new Error('Batch base must identify a commit');
  const parent = realpathSync.native(outputParent);
  const outputContext = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: parent, windowsHide: true, stdio: 'ignore' });
  if (outputContext.error) throw outputContext.error;
  if (outputContext.status !== 128) throw new Error('Choose an existing output directory outside Git repositories');

  const root = join(parent, 'batch-' + batch.id);
  const staging = join(root, '.preparing');
  const checkoutRoot = join(root, 'worktrees');
  const queue = join(root, 'queue');
  mkdirSync(root);
  const prepared = [];
  let taskId;
  try {
    mkdirSync(staging);
    mkdirSync(checkoutRoot);
    for (const task of batch.tasks) {
      taskId = task.id;
      const directory = join(staging, 'task-' + task.id);
      const worktree = join(checkoutRoot, 'task-' + task.id);
      const branch = `queue/${batch.id}/${task.id}`;
      git(repo, 'worktree', 'add', '-qb', branch, worktree, batch.base);
      prepared.push({ id: task.id, branch, worktree });
      mkdirSync(directory);
      writeFileSync(join(directory, 'task.json'), JSON.stringify({
        ...task, dependsOn: task.dependsOn ?? [], base: batch.base, worktree,
      }, null, 2) + '\n', { flag: 'wx' });
      pin(directory);
    }
    renameSync(staging, queue);
  } catch (error) {
    const cleanup = [];
    for (const { branch, worktree } of prepared.reverse()) {
      try {
        if (git(worktree, 'rev-parse', 'HEAD') !== batch.base
          || git(worktree, 'branch', '--show-current') !== branch) {
          throw new Error('Worktree changed after creation');
        }
        git(repo, 'worktree', 'remove', worktree);
        git(repo, 'update-ref', '-d', 'refs/heads/' + branch, batch.base);
      } catch (rollbackError) {
        cleanup.push(`${worktree}: ${rollbackError.message}`);
      }
    }
    if (!cleanup.length) {
      try {
        rmSync(staging, { recursive: true, force: true });
        rmdirSync(checkoutRoot);
        rmdirSync(root);
      } catch (rollbackError) {
        cleanup.push(rollbackError.message);
      }
    }
    const detail = cleanup.length ? `\nInspect incomplete batch at ${root}:\n${cleanup.join('\n')}` : '';
    throw new Error(`${taskId ? taskId + ': ' : ''}${error.message}${detail}`);
  }
  return { queue, tasks: prepared };
}

const [manifest, output, mode, ...extra] = process.argv.slice(2);
if (!manifest || !output || (mode !== undefined && mode !== '--run') || extra.length) {
  console.error('Usage: node scripts/prepare-task-queue.mjs MANIFEST EXISTING_OUTPUT_PARENT [--run]');
  process.exitCode = 2;
} else {
  try {
    const batch = prepareBatch(manifest, output);
    console.log(JSON.stringify(batch, null, 2));
    if (mode === '--run') {
      const runner = fileURLToPath(new URL('./run-task-queue.mjs', import.meta.url));
      const result = spawnSync(process.execPath, [runner, batch.queue, '2', '3600'], {
        stdio: 'inherit',
        windowsHide: true,
      });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
