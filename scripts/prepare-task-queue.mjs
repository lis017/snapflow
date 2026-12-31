import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateTaskSpec } from './task-completion.mjs';
import { validateWorkerBudget } from './run-task-queue.mjs';
import { assertTrustedTaskBase, isTaskScopePath, sameWriteScope, usesCaseInsensitivePaths } from './task-policy.mjs';

const gate = fileURLToPath(new URL('./task-completion.mjs', import.meta.url));
const idPattern = /^[a-z][a-z0-9-]{0,63}$/;
const shaPattern = /^[0-9a-f]{40}$/;
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }).trim();
}

function validateBatch(batch, foldsCase) {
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
    if (!Array.isArray(task.scope) || !task.scope.length || !task.scope.every(isTaskScopePath)) {
      throw new Error(task.id + ': declare valid write scope');
    }
    if (task.resources !== undefined && (!Array.isArray(task.resources)
      || task.resources.some(id => typeof id !== 'string' || !idPattern.test(id)))) {
      throw new Error(task.id + ': declare valid shared resources');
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

  if (batch.requests !== undefined || batch.tasks.some(task => Object.hasOwn(task, 'requestIds'))) validateRouting(batch, foldsCase);
  for (const task of batch.tasks) {
    try {
      validateTaskSpec({ ...task, base: batch.base });
    } catch (error) {
      throw new Error(task.id + ': ' + error.message);
    }
  }
  const remaining = new Set(dependencies.keys());
  while (remaining.size) {
    const runnable = [...remaining].filter(id => dependencies.get(id).every(prerequisite => !remaining.has(prerequisite)));
    if (!runnable.length) throw new Error(`Dependency cycle prevents scheduling: ${[...remaining].join(', ')}`);
    for (const id of runnable) remaining.delete(id);
  }
}

function validateRouting({ requests, tasks }, foldsCase) {
  if (!Array.isArray(requests) || !requests.length || new Set(requests).size !== requests.length
    || requests.some(id => typeof id !== 'string' || !idPattern.test(id))) {
    throw new Error('Declare unique request IDs for a routed batch');
  }
  const covered = new Set();
  for (const task of tasks) {
    if (!Array.isArray(task.requestIds) || !task.requestIds.length
      || new Set(task.requestIds).size !== task.requestIds.length
      || task.requestIds.some(id => !requests.includes(id))) {
      throw new Error(task.id + ': link the task to declared request IDs');
    }
    task.requestIds.forEach(id => covered.add(id));
    if (!Array.isArray(task.resources) || task.resources.some(id => typeof id !== 'string' || !idPattern.test(id))
      || !Array.isArray(task.dependencies) || task.dependencies.some(sha => typeof sha !== 'string' || !shaPattern.test(sha))) {
      throw new Error(task.id + ': declare write scope, shared resources and prerequisite commit SHAs');
    }
  }
  const missing = requests.filter(id => !covered.has(id));
  if (missing.length) throw new Error('Unassigned requests: ' + missing.join(', '));
  for (const [index, task] of tasks.entries()) {
    for (const other of tasks.slice(index + 1)) {
      if (task.scope.some(path => other.scope.some(candidate => sameWriteScope(path, candidate, foldsCase)))) {
        throw new Error(`Overlapping write scopes: ${task.id} and ${other.id}. Assign one owner or start a later batch from the integrated prerequisite.`);
      }
    }
  }
}

function preview(batch, foldsCase) {
  const pending = [...batch.tasks];
  const done = new Set();
  const waves = [];
  while (pending.length) {
    const wave = [];
    const resources = new Set();
    for (const task of pending) {
      if (!(task.dependsOn ?? []).every(id => done.has(id))
        || (task.resources ?? []).some(resource => resources.has(resource))
        || wave.some(other => (task.scope ?? []).some(path =>
          (other.scope ?? []).some(candidate => sameWriteScope(path, candidate, foldsCase))))) continue;
      wave.push(task);
      for (const resource of task.resources ?? []) resources.add(resource);
    }
    waves.push(wave.map(task => task.id));
    for (const task of wave) {
      done.add(task.id);
      pending.splice(pending.indexOf(task), 1);
    }
  }
  const serializedScopes = batch.tasks.flatMap((task, index) => batch.tasks.slice(index + 1)
    .filter(other => task.scope.some(path => other.scope.some(candidate => sameWriteScope(path, candidate, foldsCase))))
    .map(other => [task.id, other.id]));
  return { id: batch.id, base: batch.base, requests: batch.requests ?? null, waves, serializedScopes,
    tasks: batch.tasks.map(task => ({
      id: task.id, requestIds: task.requestIds ?? [], scope: task.scope,
      dependsOn: task.dependsOn ?? [], dependencies: task.dependencies ?? [], resources: task.resources ?? [], branch: `queue/${batch.id}/${task.id}`,
    })) };
}

function pin(directory) {
  const result = spawnSync(process.execPath, [gate, 'pin', directory], { encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  const receipt = JSON.parse(result.stdout);
  if (result.status !== 0 || receipt.status !== 'queued') {
    throw new Error(receipt.reason ?? 'Task pin failed');
  }
}

function readBatch(manifest, repo, trustedBase, foldsCase) {
  const batch = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/u, ''));
  validateBatch(batch, foldsCase);
  if (git(repo, 'cat-file', '-t', batch.base) !== 'commit') throw new Error('Batch base must identify a commit');
  assertTrustedTaskBase(repo, batch.base, trustedBase);
  for (const task of batch.tasks) {
    const prerequisites = task.dependencies ?? [];
    if (!Array.isArray(prerequisites) || prerequisites.some(sha => typeof sha !== 'string' || !shaPattern.test(sha))) {
      throw new Error(task.id + ': use full prerequisite commit SHAs');
    }
    for (const sha of prerequisites) {
      const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', sha, batch.base], {
        cwd: repo, windowsHide: true, stdio: 'ignore',
      });
      if (ancestor.error) throw ancestor.error;
      if (ancestor.status !== 0) throw new Error(`${task.id}: prerequisite commit ${sha} is missing from the batch base`);
    }
  }
  return batch;
}

function prepareBatch(batch, repo, outputParent) {
  const parent = realpathSync(outputParent);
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

const args = process.argv.slice(2);
const hasTrustedBase = args[0] === '--trusted-base';
const trustedBase = hasTrustedBase ? args.splice(0, 2)[1] : undefined;
const planOnly = args[0] === '--plan';
const [manifest, output, mode, ...extra] = planOnly ? args.slice(1) : args;
if ((hasTrustedBase && !shaPattern.test(trustedBase ?? '')) || !manifest || (planOnly ? output !== undefined : !output || (mode !== undefined && mode !== '--run') || extra.length)) {
  console.error('Usage: node scripts/prepare-task-queue.mjs [--trusted-base SHA] [--plan] MANIFEST [EXISTING_OUTPUT_PARENT]');
  process.exitCode = 2;
} else {
  try {
    const repo = realpathSync(git(process.cwd(), 'rev-parse', '--show-toplevel'));
    const foldsCase = usesCaseInsensitivePaths(repo);
    const batch = readBatch(manifest, repo, trustedBase, foldsCase);
    if (planOnly) {
      console.log(JSON.stringify(preview(batch, foldsCase), null, 2));
    } else {
      const prepared = prepareBatch(batch, repo, output);
      console.log(JSON.stringify(prepared, null, 2));
      if (mode === '--run') {
        const runner = fileURLToPath(new URL('./run-task-queue.mjs', import.meta.url));
        const result = spawnSync(process.execPath, [runner, prepared.queue, '2', '3600'], {
          stdio: 'inherit', windowsHide: true,
        });
        if (result.error) throw result.error;
        process.exitCode = result.status ?? 1;
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
