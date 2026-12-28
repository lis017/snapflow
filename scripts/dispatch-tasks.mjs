import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const shaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const id = (value) => typeof value === 'string' && idPattern.test(value);
const sha = (value) => typeof value === 'string' && shaPattern.test(value);
const key = (path) => path.toLowerCase().replaceAll('\\', '/');
const within = (path, scope) => path === scope || path.startsWith(scope + '/');

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function git(args, cwd = process.cwd(), allowMissing = false) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (allowMissing && result.status === 1) return null;
  check(result.status === 0, result.error?.message ?? result.stderr.trim());
  return result.stdout;
}

function scopePath(path) {
  return typeof path === 'string' && path.split('/').every((part) =>
    part && !['.', '..', '.git'].includes(part.toLowerCase()) &&
    !/[\\:*?"<>|\u0000-\u001f]/.test(part) && !/[. ]$/.test(part));
}

function validate(plan) {
  check(id(plan.run) && sha(plan.base), 'Expected a run ID and full base commit.');
  check(Number.isInteger(plan.limit) && plan.limit >= 1 && plan.limit <= 3,
    'Parallel limit must be between 1 and 3.');
  check(Array.isArray(plan.tasks) && plan.tasks.length, 'At least one task is required.');
  const tasks = new Map();
  for (const task of plan.tasks) {
    check(id(task.id) && !tasks.has(task.id), 'Task IDs must be unique and valid.');
    check(text(task.goal) && text(task.acceptance), task.id + ': missing goal or acceptance.');
    check(Array.isArray(task.writes) && task.writes.length && task.writes.every(scopePath),
      task.id + ': expected repository-relative file or directory scopes.');
    check(Array.isArray(task.requires) && task.requires.every(id) &&
      new Set(task.requires).size === task.requires.length, task.id + ': invalid prerequisites.');
    check(task.start === undefined || sha(task.start), task.id + ': invalid integrated base SHA.');
    const result = task.result;
    check(result === undefined || (
      (result.status === 'failed' && text(result.reason)) ||
      (result.status === 'passed' && sha(result.commit) && text(result.evidence))
    ), task.id + ': invalid result.');
    tasks.set(task.id, task);
  }

  const ordered = [];
  const visited = new Set();
  const visiting = new Set();
  const ancestors = new Map();
  function visit(task) {
    check(!visiting.has(task.id), 'Dependency cycle at ' + task.id);
    if (visited.has(task.id)) return;
    visiting.add(task.id);
    const predecessors = new Set();
    for (const dependency of task.requires) {
      check(tasks.has(dependency), task.id + ': unknown prerequisite ' + dependency);
      visit(tasks.get(dependency));
      predecessors.add(dependency);
      for (const predecessor of ancestors.get(dependency)) predecessors.add(predecessor);
    }
    ancestors.set(task.id, predecessors);
    visiting.delete(task.id);
    visited.add(task.id);
    ordered.push(task);
  }
  plan.tasks.forEach(visit);

  for (const [index, task] of ordered.entries()) {
    for (const earlier of ordered.slice(0, index)) {
      if (ancestors.get(task.id).has(earlier.id)) continue;
      const overlap = task.writes.some((path) => earlier.writes.some((other) =>
        within(key(path), key(other)) || within(key(other), key(path))));
      check(!overlap, task.id + ' and ' + earlier.id + ': overlapping writes require ordering.');
    }
  }
  return ordered;
}

function isAncestor(ancestor, commit) {
  return git(['merge-base', '--is-ancestor', ancestor, commit], undefined, true) !== null;
}

function readWorktrees() {
  const records = git(['worktree', 'list', '--porcelain', '-z']).split('\0\0');
  return records.filter(Boolean).map((record) =>
    Object.fromEntries(record.split('\0').filter(Boolean).map((line) => line.split(/ (.*)/s, 2))));
}

function dispatch(plan, mode) {
  const tasks = validate(plan);
  check(git(['rev-parse', '--verify', plan.base + '^{commit}']).trim() === plan.base,
    'The batch base must be a commit.');
  const batchRef = 'refs/ai-dispatch/' + plan.run + '/base';
  const pinnedBase = git(['rev-parse', '--verify', '--quiet', batchRef], undefined, true)?.trim();
  check(!pinnedBase || plan.base === pinnedBase, 'Batch base changed after assignment.');
  const worktrees = readWorktrees();
  const root = worktrees[0].worktree;
  const states = new Map();

  for (const task of tasks) {
    const branch = 'ai-dispatch/' + plan.run + '/' + task.id;
    const ref = 'refs/heads/' + branch;
    const worktree = resolve(root + '-dispatch', plan.run, task.id);
    const startRef = 'refs/ai-dispatch/' + plan.run + '/starts/' + task.id;
    const pinnedStart = git(['rev-parse', '--verify', '--quiet', startRef], undefined, true)?.trim();
    const registered = worktrees.find((item) => key(item.worktree) === key(worktree));
    check(!registered || registered.branch === ref, task.id + ': worktree path is occupied.');
    check(!registered || pinnedStart, task.id + ': worktree is missing its original start.');
    const existingRef = git(['show-ref', '--verify', '--quiet', ref], undefined, true);
    check(existingRef === null || registered, task.id + ': branch already exists elsewhere.');
    const dependencies = task.requires.map((dependency) => states.get(dependency));
    const blockers = dependencies.filter((state) => ['failed', 'blocked', 'stale'].includes(state.status));
    let status;
    let start;
    if (blockers.length) {
      status = 'blocked';
    } else if (dependencies.some((state) => state.status !== 'passed')) {
      status = 'waiting';
    } else {
      const commits = dependencies.map((state) => state.commit);
      start = task.start ?? (commits.length
        ? commits.find((candidate) => commits.every((commit) => isAncestor(commit, candidate)))
        : plan.base);
      if (!start) {
        status = 'needs-integration';
      } else {
        check(isAncestor(plan.base, start) && commits.every((commit) => isAncestor(commit, start)),
          task.id + ': start is missing the base or a verified prerequisite.');
        check(!task.start || commits.length > 1,
          task.id + ': an explicit start is only for a multi-prerequisite integration.');
        status = registered ? 'active' : 'ready';
      }
    }
    if (start && pinnedStart && (start !== pinnedStart ||
        (registered && !isAncestor(pinnedStart, registered.HEAD)))) {
      status = 'stale';
    }
    if (task.result && !registered) {
      throw new Error(task.id + ': result requires an assigned worktree.');
    }
    if (task.result && status === 'active') {
      if (task.result.status === 'passed') {
        const commit = task.result.commit;
        check(commit === registered.HEAD && git(['status', '--porcelain', '--untracked-files=all'], worktree) === '',
          task.id + ': passed result must match the clean worktree HEAD.');
        const changed = git(['diff', '--name-only', '--no-renames', '-z', start, commit]).split('\0').filter(Boolean);
        check(changed.length && changed.every((path) => task.writes.some((scope) => within(path, scope))),
          task.id + ': candidate has no changes or changes outside its write scope.');
      }
      status = task.result.status;
    }
    states.set(task.id, { ...task, branch, worktree, status, start,
      pinnedStart, startRef, workerOutstanding: Boolean(registered && !task.result),
      ...(status === 'passed' && { commit: task.result.commit }),
      ...(blockers.length > 0 && { blockedBy: blockers.map((state) => state.id) }) });
  }

  const active = [...states.values()].filter((task) => task.workerOutstanding).length;
  const capacity = Math.max(0, plan.limit - active);
  const ready = [...states.values()].filter((task) => task.status === 'ready').slice(0, capacity);
  if (mode === 'assign' && ready.length) {
    const missingRef = '0'.repeat(plan.base.length);
    if (!pinnedBase) git(['update-ref', batchRef, plan.base, missingRef]);
    for (const task of ready) {
      if (!task.pinnedStart) git(['update-ref', task.startRef, task.start, missingRef]);
      git(['worktree', 'add', '-b', task.branch, task.worktree, task.start]);
      task.status = 'assigned';
    }
  }
  const assignments = [...states.values()].map(({ pinnedStart, startRef, workerOutstanding, ...task }) => task);
  return { run: plan.run, tasks: assignments };
}

try {
  const [mode, file, ...extra] = process.argv.slice(2);
  check(['check', 'assign'].includes(mode) && file && !extra.length,
    'Usage: node scripts/dispatch-tasks.mjs <check|assign> <plan.json>');
  const plan = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  console.log(JSON.stringify(dispatch(plan, mode), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
