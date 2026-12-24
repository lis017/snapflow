import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireQueueLease } from './task-queue-lease.mjs';
import { runBudgetedTurn } from './codex-budget-worker.mjs';

const childEntry = fileURLToPath(new URL('./task-queue-child.mjs', import.meta.url));
const gate = fileURLToPath(new URL('./task-completion.mjs', import.meta.url));
const integrationScript = fileURLToPath(new URL('./integrate-worktree.mjs', import.meta.url));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const reasons = {
  tokens: 'Worker token budget exhausted',
  time: 'Worker wall-time budget exhausted',
  retries: 'Worker retry budget exhausted',
  usage: 'Worker usage could not be confirmed',
  'worker-approval': 'Worker requested an operation that needs separate authorization',
};
const integer = (value, min, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
const validBudget = budget => integer(budget?.tokens, 1)
  && integer(budget.workerSeconds, 1, 28800) && integer(budget.repairs, 0, 20);
const chargedTokens = history => history.calls.reduce((sum, call) =>
  sum + (call.tokens ?? call.reservedTokens ?? 0), 0);
const retryCount = history => history.calls.length - new Set(history.calls.map(call => call.phase)).size;
const inScope = (path, allowed) => path === allowed || path.startsWith(allowed + '/');

function save(path, data) {
  const temp = path + '.tmp';
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n');
  renameSync(temp, path);
}

function loadTask(queue, folder) {
  const dir = join(queue, folder);
  let spec;
  try {
    spec = read(join(dir, 'task.json'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return { folder, reason: 'Cannot read task.json as JSON' };
  }
  if (typeof spec?.id !== 'string' || !spec.id) return { folder, reason: 'Missing task ID in task.json' };
  if (spec.dependsOn !== undefined && !Array.isArray(spec.dependsOn)) {
    return { folder, spec, reason: 'Invalid dependsOn in task.json' };
  }

  const state = join(dir, 'queue-state.json');
  let history;
  try {
    history = read(state);
  } catch (error) {
    if (error.code !== 'ENOENT') return { folder, spec, reason: 'Cannot read queue-state.json as JSON' };
    history = { calls: [], spentSeconds: 0 };
  }
  if (history?.approval && (typeof history.approval.id !== 'string'
      || !Object.hasOwn(reasons, history.approval.reason))
    || history?.approvedBudget && !validBudget(history.approvedBudget)
    || history?.approvals && !Array.isArray(history.approvals)
    || !Array.isArray(history?.calls) || !Number.isSafeInteger(history.spentSeconds) || history.spentSeconds < 0
    || (history.reservedThroughSeconds !== undefined
      && (!Number.isSafeInteger(history.reservedThroughSeconds) || history.reservedThroughSeconds <= history.spentSeconds))
    || (history.reservationStartedAt !== undefined && (history.reservedThroughSeconds === undefined
      || !Number.isSafeInteger(history.reservationStartedAt) || history.reservationStartedAt < 0))
    || !history.calls.every(call => ['implement', 'review'].includes(call?.phase)
      && ['interrupted', 'finished'].includes(call.status)
      && (call.reservedTokens === undefined || integer(call.reservedTokens, 1))
      && (call.tokens === null || (Number.isSafeInteger(call.tokens) && call.tokens >= 0)))) {
    return { folder, spec, reason: 'Invalid worker history in queue-state.json' };
  }
  const pending = history.pendingResult;
  const sha = /^[a-f0-9]{40}$/;
  const last = history.calls.at(-1);
  if (pending !== undefined && (last?.status !== 'finished' || !sha.test(pending?.head ?? '')
    || (pending.tree !== undefined && !sha.test(pending.tree))
    || (last.phase === 'review' && (typeof pending.binding !== 'string' || !pending.output
      || typeof pending.output !== 'object' || Array.isArray(pending.output))))) {
    return { folder, spec, reason: 'Invalid pending worker result in queue-state.json' };
  }
  return { dir, spec, state, history };
}

function decision(action, dir, env) {
  const args = env ? [childEntry, gate, action, dir] : [gate, action, dir];
  try {
    return JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, env }));
  } catch (error) {
    if (error.stdout) return JSON.parse(error.stdout);
    throw error;
  }
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function stopIfOutOfScope(spec) {
  const cwd = spec.worktree;
  const changed = [...git(cwd, 'diff', '--name-only', '--no-renames', '-z', 'HEAD', '--').split('\0'),
    ...git(cwd, 'ls-files', '--others', '--exclude-standard', '-z').split('\0')].filter(Boolean);
  if (changed.some(path => !spec.scope.some(allowed => inScope(path, allowed)))) {
    throw new Error('Worker modified files outside the pinned scope; changes kept for review');
  }
  return [...new Set(changed)];
}

function overlaps(a, b) {
  return a.worktree === b.worktree || a.resources.some(resource => b.resources.includes(resource))
    || (a.repo === b.repo && a.scope.some(path => b.scope.some(other => inScope(path, other) || inScope(other, path))));
}

async function codexWorker({ phase, spec, brief, remainingSeconds, remainingTokens, lastFailure, checkpoint, leaseEnv }) {
  const instructions = phase === 'review'
    ? 'Act as the independent reviewer in a read-only checkout. Examine the candidate diff against BASE and the verification receipt. Start from the exact requirements below. Return only JSON with criteria: [{id, passed, reason}] and, for deep work, measurement: {metric, environment, runs, values}. Do not guess any measurements or approve on generic test success alone.'
    : 'Implement the pinned requirements. Inspect any existing worktree changes as a checkpoint from a previous attempt. If this is a repair, inspect the named failures and fix only within SCOPE. Run focused tests. Do not change the task spec, test criteria, or Git history. Do not push, deploy, spend, or touch production. Leave the working changes for the supervisor to commit.';
  const prompt = [instructions, 'BASE: ' + spec.base, JSON.stringify(brief),
    lastFailure ? 'Previous result:\n' + JSON.stringify(lastFailure) : ''].join('\n');
  const outcome = await runBudgetedTurn({
    cwd: spec.worktree, prompt, phase, remainingTokens, timeoutMs: remainingSeconds * 1000, checkpoint, leaseEnv,
  });
  if (phase === 'review' && !outcome.stopReason) {
    try { outcome.output = JSON.parse(outcome.output); } catch { outcome.output = null; }
  }
  return outcome;
}

export function approveBudget(queueDir, taskId, requestId, budget) {
  const queue = resolve(queueDir);
  const lease = acquireQueueLease(queue);
  try {
    const matches = readdirSync(queue, { withFileTypes: true }).filter(entry => entry.isDirectory())
      .map(entry => loadTask(queue, entry.name)).filter(task => task?.spec?.id === taskId);
    if (matches.length !== 1 || matches[0].reason) throw new Error('Task is missing, ambiguous or invalid');
    const { spec, dir, state, history } = matches[0];
    const approval = history.approval;
    if (!approval || approval.id !== requestId) throw new Error('Approval request is no longer current');
    const previous = history.approvedBudget ?? spec.budget;
    const reason = approval.reason;
    if (!validBudget(budget) || budget.tokens < previous.tokens
      || budget.workerSeconds < previous.workerSeconds || budget.repairs < previous.repairs
      || budget.tokens <= chargedTokens(history) || budget.workerSeconds <= history.spentSeconds
      || budget.repairs < retryCount(history)
        + Number(history.calls.some(call => call.phase === approval.phase))
      || (['tokens', 'usage'].includes(reason) && budget.tokens <= previous.tokens)
      || (reason === 'time' && budget.workerSeconds <= previous.workerSeconds)
      || (reason === 'retries' && budget.repairs <= previous.repairs)) {
      throw new Error('Supply cumulative limits that cover spent usage and increase the exhausted limit');
    }
    const pinned = decision('spec', dir);
    if (!pinned.budget) throw new Error('Task specification is no longer valid');
    history.approvedBudget = budget;
    (history.approvals ??= []).push({ ...approval, budget, approvedAt: new Date().toISOString() });
    delete history.approval;
    save(state, history);
    return { id: taskId, approved: requestId, budget };
  } finally {
    lease.release();
  }
}

export function validateWorkerBudget({ workerSeconds, tokens, repairs } = {}) {
  if (!Number.isSafeInteger(workerSeconds) || workerSeconds < 1 || workerSeconds > 28800
    || !Number.isSafeInteger(tokens) || tokens < 1
    || !Number.isSafeInteger(repairs) || repairs < 0 || repairs > 2) {
    throw new Error('Specify workerSeconds (1–28800), tokens and repairs (0–2)');
  }
}

export async function runQueue(queueDir, execute = codexWorker, { concurrency = 3, runSeconds = 8 * 3600, integrationDir } = {}) {
  const queue = resolve(queueDir);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 15) throw new Error('Concurrency must be 1–15');
  const lease = acquireQueueLease(queue);
  const childEnv = { ...process.env, ...lease.env };
  const writeGit = (cwd, ...args) => execFileSync(process.execPath, [childEntry, '--git', ...args], {
    cwd, env: childEnv, encoding: 'utf8', windowsHide: true,
  });
  const start = performance.now();
  const active = new Map();
  try {
    const entries = readdirSync(queue, { withFileTypes: true }).filter(item => item.isDirectory())
      .map(item => loadTask(queue, item.name)).filter(Boolean);
    const ids = entries.filter(entry => entry.spec).map(entry => entry.spec.id);
    if (new Set(ids).size !== ids.length) throw new Error('Duplicate queue task ID');
    const tasks = entries.filter(entry => !entry.reason);
    const current = task => {
      const row = decision('status', task.dir);
      const approval = task.history.approval;
      return approval ? { ...row, status: 'approval-needed', reason: reasons[approval.reason], approval } : row;
    };
    const remainingRun = () => Math.floor(runSeconds - (performance.now() - start) / 1000);

    async function work(task) {
      const { dir, spec, state, history } = task;
      const started = performance.now();
      let chargedElapsed = 0;
      const persist = () => save(state, history);
      const pause = (reason, phase) => {
        history.approval = { id: randomUUID(), reason, phase, requestedAt: new Date().toISOString() };
        persist();
      };
      if (history.reservedThroughSeconds !== undefined) {
        const elapsedMs = Date.now() - history.reservationStartedAt;
        // Missing legacy timestamps or a reversed clock retain the full reservation.
        history.spentSeconds = Number.isFinite(elapsedMs) && elapsedMs >= 0
          ? Math.min(history.reservedThroughSeconds, history.spentSeconds + Math.max(1, Math.ceil(elapsedMs / 1000)))
          : history.reservedThroughSeconds;
        delete history.reservedThroughSeconds;
        delete history.reservationStartedAt;
        persist();
      }
      const budget = history.approvedBudget ?? spec.budget;
      validateWorkerBudget(budget);
      const { workerSeconds, tokens, repairs } = budget;
      const brief = decision('spec', dir);
      let status = current(task);
      const pendingPaths = stopIfOutOfScope(spec);
      if (pendingPaths.length && !history.calls.some(call => call.phase === 'implement')) {
        throw new Error('Uncommitted changes predate the queue; preserve them for the user');
      }
      try {
        while (remainingRun() > 0) {
          const pending = history.pendingResult;
          if (pending) {
            decision('spec', dir);
            const last = history.calls.at(-1);
            const head = git(spec.worktree, 'rev-parse', 'HEAD');
            if (last.phase === 'review') {
              if (head !== pending.head || read(join(dir, 'verification.json')).binding !== pending.binding) {
                throw new Error('Candidate or verification changed before review could be recorded');
              }
              save(join(dir, 'review.json'), { ...pending.output, binding: pending.binding,
                reviewer: 'queue-review-session-' + history.calls.length });
            } else if (head === pending.head) {
              const changes = stopIfOutOfScope(spec);
              if (!changes.length) {
                delete history.pendingResult;
                persist();
                throw new Error('Worker returned no implementation changes');
              }
              writeGit(spec.worktree, 'add', '-A', '--', ...changes);
              pending.tree = git(spec.worktree, 'write-tree');
              persist();
              writeGit(spec.worktree, 'commit', '-m', 'work: ' + spec.id);
            } else if (!pending.tree || stopIfOutOfScope(spec).length
              || git(spec.worktree, 'show', '-s', '--format=%P %T', head) !== pending.head + ' ' + pending.tree) {
              throw new Error('Candidate HEAD changed before the worker result could be committed');
            }
            delete history.pendingResult;
            persist();
            status = current(task);
            if (last.phase === 'review' && status.status === 'review-needed') {
              throw new Error('Reviewer did not supply the required criterion or measurement evidence');
            }
            continue;
          }
          if (status.status === 'ready' || status.status === 'approval-needed') return;
          if (status.status === 'verification-needed') {
            status = decision('verify', dir, childEnv);
            continue;
          }
          const recoverable = pendingPaths.length && status.reason === 'Commit candidate changes first';
          if (!['queued', 'repair-needed', 'review-needed'].includes(status.status) && !recoverable) return;
          const phase = status.status === 'review-needed' ? 'review' : 'implement';
          const phaseStarted = history.calls.some(call => call.phase === phase);
          const elapsed = Math.floor((performance.now() - started) / 1000);
          const seconds = Math.min(workerSeconds - history.spentSeconds - (elapsed - chargedElapsed), remainingRun());
          const remainingTokens = tokens - chargedTokens(history);
          if (seconds < 1) return pause('time', phase);
          const legacyUnknown = history.calls.find(call => call.tokens === null && call.reservedTokens === undefined);
          if (legacyUnknown) {
            legacyUnknown.reservedTokens = Math.max(1, remainingTokens);
            return pause('usage', phase);
          }
          if (remainingTokens <= 0) return pause('tokens', phase);
          if (phaseStarted && retryCount(history) >= repairs) return pause('retries', phase);

          const receipt = phase === 'review' ? read(join(dir, 'verification.json')) : null;
          const worktreeHead = git(spec.worktree, 'rev-parse', 'HEAD');
          decision('spec', dir);
          const elapsedBeforeWorker = Math.ceil((performance.now() - started) / 1000);
          const liveSeconds = Math.min(
            workerSeconds - history.spentSeconds - (elapsedBeforeWorker - chargedElapsed), remainingRun());
          if (liveSeconds < 1) return pause('time', phase);
          const record = { phase, status: 'interrupted', tokens: null, reservedTokens: remainingTokens };
          history.calls.push(record);
          history.spentSeconds += elapsedBeforeWorker - chargedElapsed;
          chargedElapsed = elapsedBeforeWorker;
          history.reservedThroughSeconds = history.spentSeconds + liveSeconds;
          history.reservationStartedAt = Date.now();
          persist();
          let outcome;
          try {
            outcome = await execute({ taskDir: dir, phase, spec,
              brief: receipt ? { ...brief, verification: receipt } : brief, remainingSeconds: liveSeconds,
              remainingTokens, lastFailure: status, attempt: history.calls.length, leaseEnv: lease.env,
              checkpoint: progress => { record.progress = progress; persist(); } });
          } catch {
            record.terminalStatus = 'worker-error';
            return pause('usage', phase);
          }
          record.tokens = integer(outcome.tokens, 0) ? outcome.tokens : null;
          record.terminalStatus = outcome.terminalStatus;
          const reason = outcome.stopReason ?? (record.tokens === null ? 'usage'
            : record.tokens >= remainingTokens ? 'tokens' : null);
          if (reason && Object.hasOwn(reasons, reason)) return pause(reason, phase);
          if (reason && record.tokens === null) return pause('usage', phase);
          if (reason) {
            persist();
            throw new Error('Codex worker failed before returning a usable result');
          }
          if (phase === 'review' && (!outcome.output || typeof outcome.output !== 'object'
            || Array.isArray(outcome.output))) {
            persist();
            throw new Error('Reviewer did not supply a usable result');
          }
          record.status = 'finished';
          history.pendingResult = { head: worktreeHead,
            ...(phase === 'review' && { binding: receipt.binding, output: outcome.output }) };
          persist();
        }
      } finally {
        history.spentSeconds += Math.ceil((performance.now() - started) / 1000) - chargedElapsed;
        delete history.reservedThroughSeconds;
        delete history.reservationStartedAt;
        persist();
      }
    }

    const attempted = new Set();
    const errors = new Map();
    while (remainingRun() > 0) {
      const all = new Map(tasks.map(task => [task.spec.id, current(task)]));
      for (const task of tasks) {
        if (active.size >= concurrency) break;
        const row = all.get(task.spec.id);
        const recoverable = row.reason === 'Commit candidate changes first'
          && task.history.calls.some(call => call.phase === 'implement');
        if (attempted.has(task.spec.id) || row.approval || (!recoverable && !['queued', 'verification-needed', 'review-needed', 'repair-needed'].includes(row.status))
          || (task.spec.dependsOn ?? []).some(dependency => all.get(dependency)?.status !== 'ready')) continue;
        const withSpec = row;
        if ([...active.values()].some(other => overlaps(withSpec, other.row))) continue;
        attempted.add(task.spec.id);
        const promise = work(task).catch(error => errors.set(task.spec.id, error.message))
          .finally(() => active.delete(task.spec.id));
        active.set(task.spec.id, { row: withSpec, promise });
      }
      if (active.size === 0) break;
      await Promise.race([...active.values()].map(worker => worker.promise));
    }
    await Promise.all([...active.values()].map(worker => worker.promise));
    const integration = [];
    if (integrationDir) {
      const merged = new Set();
      const ready = tasks.filter(task => !errors.has(task.spec.id) && current(task).status === 'ready');
      while (remainingRun() > 0) {
        const index = ready.findIndex(task => (task.spec.dependsOn ?? []).every(id => merged.has(id)));
        if (index < 0) break;
        const [task] = ready.splice(index, 1);
        const row = current(task);
        try {
          if (row.status !== 'ready') throw new Error('Task became stale before integration');
          const requirements = task.spec.dependencies.flatMap(sha => ['--requires', sha]);
          execFileSync(process.execPath, [childEntry, integrationScript, row.head, ...requirements], {
            cwd: resolve(integrationDir), env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024, windowsHide: true,
          });
          integration.push({ id: task.spec.id, candidate: row.head, status: 'passed' });
          merged.add(task.spec.id);
        } catch {
          integration.push({ id: task.spec.id, candidate: row.head, status: 'blocked', reason: 'Integration verification failed' });
        }
      }
      for (const task of ready) integration.push({ id: task.spec.id, status: 'waiting', reason: 'Integration dependency or time budget' });
    }
    const statuses = new Map(tasks.map(task => [task.spec.id, current(task)]));
    const rows = tasks.map(task => {
      const id = task.spec.id;
      const { status, reason, level, approval } = statuses.get(id);
      const waiting = (task.spec.dependsOn ?? []).filter(dependency => statuses.get(dependency)?.status !== 'ready');
      const calls = task.history.calls;
      return { id, status: errors.has(id) ? 'blocked' : status, reason: errors.get(id) ?? reason,
        waiting, level, workerCalls: calls.length, reviewCalls: calls.filter(call => call.phase === 'review').length,
        accountedTokens: chargedTokens(task.history),
        ...(approval && { approval, budget: task.history.approvedBudget ?? task.spec.budget }),
        tokens: calls.length && calls.every(call => Number.isSafeInteger(call.tokens))
          ? calls.reduce((sum, call) => sum + call.tokens, 0) : null };
    });
    for (const entry of entries.filter(entry => entry.reason)) {
      rows.push({ id: entry.spec?.id ?? entry.folder, folder: entry.folder, status: 'blocked',
        reason: entry.reason, waiting: [], workerCalls: null, tokens: null });
    }
    const calls = tasks.flatMap(task => task.history.calls);
    const reported = calls.filter(call => Number.isSafeInteger(call.tokens));
    const report = {
      elapsedMs: Math.round(performance.now() - start),
      counts: rows.reduce((counts, row) => ({ ...counts, [row.status]: (counts[row.status] ?? 0) + 1 }), {}),
      batchReportedTokens: reported.length ? reported.reduce((sum, call) => sum + call.tokens, 0) : null,
      callsWithoutUsage: calls.length - reported.length,
      ...(integrationDir && { integration }),
      tasks: rows,
    };
    save(join(queue, 'report.json'), report);
    return report;
  } finally {
    try {
      await Promise.all([...active.values()].map(worker => worker.promise));
    } finally {
      lease.release();
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === 'approve') {
    const [, queue, id, request, tokens, workerSeconds, repairs, ...extra] = args;
    if (!request || extra.length || ![tokens, workerSeconds, repairs].every(value => /^\d+$/.test(value))) {
      throw new Error('Usage: node scripts/run-task-queue.mjs approve QUEUE TASK REQUEST TOTAL_TOKENS TOTAL_SECONDS TOTAL_REPAIRS');
    }
    console.log(JSON.stringify(approveBudget(queue, id, request, {
      tokens: Number(tokens), workerSeconds: Number(workerSeconds), repairs: Number(repairs),
    })));
  } else {
    const [queue, concurrency = '3', seconds = '28800', integrationDir, ...extra] = args;
    if (!queue || extra.length || !/^\d+$/.test(seconds) || Number(seconds) < 1 || Number(seconds) > 28800) {
      throw new Error('Usage: node scripts/run-task-queue.mjs QUEUE_DIR [CONCURRENCY] [RUN_SECONDS] [INTEGRATION_WORKTREE]');
    }
    const result = await runQueue(queue, codexWorker, {
      concurrency: Number(concurrency), runSeconds: Number(seconds), integrationDir,
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.tasks.some(task => task.status !== 'ready') || result.integration?.some(entry => entry.status !== 'passed')) {
      process.exitCode = 1;
    }
  }
}
