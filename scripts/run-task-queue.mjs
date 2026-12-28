import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { acquireQueueLease } from './task-queue-lease.mjs';

const childEntry = fileURLToPath(new URL('./task-queue-child.mjs', import.meta.url));
const gate = fileURLToPath(new URL('./task-completion.mjs', import.meta.url));
const logger = fileURLToPath(new URL('./codex-session.mjs', import.meta.url));
const integrationScript = fileURLToPath(new URL('./integrate-worktree.mjs', import.meta.url));
const executeFile = promisify(execFile);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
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
  if (!Array.isArray(history?.calls) || !Number.isSafeInteger(history.spentSeconds) || history.spentSeconds < 0
    || (history.reservedThroughSeconds !== undefined
      && (!Number.isSafeInteger(history.reservedThroughSeconds) || history.reservedThroughSeconds <= history.spentSeconds))
    || (history.reservationStartedAt !== undefined && (history.reservedThroughSeconds === undefined
      || !Number.isSafeInteger(history.reservationStartedAt) || history.reservationStartedAt < 0))
    || !history.calls.every(call => ['implement', 'review'].includes(call?.phase)
      && ['interrupted', 'finished'].includes(call.status)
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

async function codexWorker({ taskDir, phase, spec, brief, remainingSeconds, lastFailure, attempt, leaseEnv }) {
  const promptFile = join(taskDir, `prompt-${phase}-${attempt}.txt`);
  const finalFile = join(taskDir, `final-${phase}-${attempt}.txt`);
  const judge = spec.roundDecision && phase === 'review';
  const schemaFile = join(taskDir, 'round-judge.schema.json');
  if (judge) {
    save(schemaFile, {
      type: 'object', additionalProperties: false, required: ['decision', 'reason', 'criteria'],
      properties: {
        decision: { type: 'string', enum: ['accept', 'retry', 'stop'] },
        reason: { type: 'string' },
        criteria: { type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['id', 'passed', 'reason'],
          properties: { id: { type: 'string' }, passed: { type: 'boolean' }, reason: { type: 'string' } },
        } },
      },
    });
  }
  const instructions = phase === 'review'
    ? 'Act as the independent reviewer in a read-only checkout. Examine the candidate diff against BASE and the verification receipt. Start from the exact requirements below. Return only JSON with criteria: [{id, passed, reason}] and, for deep work, measurement: {metric, environment, runs, values}. Do not guess any measurements or approve on generic test success alone.'
    : 'Implement the pinned requirements. If this is a repair, inspect the named failures and fix only within SCOPE. Run focused tests. Do not change the task spec, test criteria, or Git history. Do not push, deploy, spend, or touch production. Leave the working changes for the supervisor to commit.';
  writeFileSync(promptFile, [instructions, `BASE: ${spec.base}`, JSON.stringify(brief),
    lastFailure ? 'Previous result:\n' + JSON.stringify(lastFailure) : '',
    judge ? 'You decide the next round. Include decision (accept, retry, or stop) and a nonempty reason in the JSON. Accept only with all machine checks and criteria passing. Retry only for a concrete, fixable failure within the pinned scope. Stop if neither applies. For each criterion, record actual evidence or why it could not pass.' : '',
  ].join('\n'), { flag: 'wx' });
  const shell = process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : [];
  const env = Object.fromEntries(Object.entries({ ...process.env, ...leaseEnv }).filter(([key]) =>
    !/^(?:OPENAI_API_KEY$|AZURE_OPENAI_API_KEY$|AWS_|GITHUB_TOKEN$|GH_TOKEN$)/i.test(key)));
  const { stdout } = await executeFile(process.execPath, [childEntry, logger, 'run', '--prompt-file', promptFile,
    '--log-dir', join(taskDir, 'telemetry'), '--timeout-ms', String(remainingSeconds * 1000),
    '--', '-a', 'never', 'exec', '--json', '--color', 'never', ...shell, '--no-subagents',
    ...(spec.roundDecision ? ['--ignore-user-config', '--web-search', 'disabled'] : []),
    ...(judge ? ['--output-schema', schemaFile] : []),
    '-s', phase === 'review' ? 'read-only' : 'workspace-write', '-o', finalFile, '-'], {
    cwd: spec.worktree, env, windowsHide: true,
  });
  const telemetry = JSON.parse(stdout);
  const output = phase === 'review' ? read(finalFile) : null;
  return { output, tokens: telemetry.usage?.total ?? null };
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
    const current = task => decision('status', task.dir);
    const remainingRun = () => Math.floor(runSeconds - (performance.now() - start) / 1000);

    async function work(task) {
      const { dir, spec, state, history } = task;
      const started = performance.now();
      let chargedElapsed = 0;
      const persist = () => save(state, history);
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
      validateWorkerBudget(spec.budget);
      const { workerSeconds, tokens, repairs } = spec.budget;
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
              const currentReceipt = read(join(dir, 'verification.json'));
              if (head !== pending.head || currentReceipt.binding !== pending.binding
                || (spec.roundDecision && currentReceipt.attempts !== pending.verificationAttempt)) {
                throw new Error('Candidate or verification changed before review could be recorded');
              }
              save(join(dir, 'review.json'), { ...pending.output, binding: pending.binding,
                reviewer: 'queue-review-session-' + history.calls.length,
                ...(spec.roundDecision && { verificationAttempt: pending.verificationAttempt }) });
              if (spec.roundDecision) {
                last.verdict = { head, decision: pending.output.decision, reason: pending.output.reason };
              }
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
          const phaseCalls = history.calls.filter(call => call.phase === phase);
          const isResume = phaseCalls.at(-1)?.status === 'interrupted';
          const isFirst = phaseCalls.length === 0;
          if (!isFirst && !isResume && phaseCalls.length >= 1 + repairs) throw new Error('Worker retry budget exhausted');
          if (isResume && phaseCalls.length > 1 + repairs) throw new Error('Worker resume budget exhausted');
          const used = history.calls.reduce((sum, call) => sum + (call.tokens ?? 0), 0);
          if (used >= tokens || history.calls.some(call => call.status === 'finished' && call.tokens === null)) {
            throw new Error('Token budget spent or previous usage unavailable');
          }
          const elapsed = Math.floor((performance.now() - started) / 1000);
          const seconds = Math.min(workerSeconds - history.spentSeconds - (elapsed - chargedElapsed), remainingRun());
          if (seconds < 1) throw new Error('Worker wall-time budget exhausted');
          const record = { phase, status: 'interrupted', tokens: null };
          history.calls.push(record);
          history.spentSeconds += elapsed - chargedElapsed;
          chargedElapsed = elapsed;
          history.reservedThroughSeconds = history.spentSeconds + seconds;
          history.reservationStartedAt = Date.now();
          persist();
          const receipt = phase === 'review' ? read(join(dir, 'verification.json')) : null;
          const worktreeHead = git(spec.worktree, 'rev-parse', 'HEAD');
          decision('spec', dir);
          const outcome = await execute({ taskDir: dir, phase, spec,
            brief: receipt ? { ...brief, verification: receipt } : brief, remainingSeconds: seconds,
            lastFailure: status, attempt: history.calls.length, leaseEnv: lease.env });
          record.tokens = outcome.tokens;
          record.status = 'finished';
          history.pendingResult = { head: worktreeHead,
            ...(phase === 'review' && { binding: receipt.binding, output: outcome.output,
              ...(spec.roundDecision && { verificationAttempt: receipt.attempts }) }) };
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
        if (attempted.has(task.spec.id) || (!recoverable && !['queued', 'verification-needed', 'review-needed', 'repair-needed'].includes(row.status))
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
      const { status, reason, level, head } = statuses.get(id);
      const waiting = (task.spec.dependsOn ?? []).filter(dependency => statuses.get(dependency)?.status !== 'ready');
      const calls = task.history.calls;
      return { id, status: errors.has(id) ? 'blocked' : status, reason: errors.get(id) ?? reason,
        waiting, level, workerCalls: calls.length, reviewCalls: calls.filter(call => call.phase === 'review').length,
        ...(task.spec.roundDecision && { head, verdicts: calls.flatMap(call => call.verdict ? [call.verdict] : []) }),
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
  const [queue, concurrency = '3', seconds = '28800', integrationDir, ...extra] = process.argv.slice(2);
  if (!queue || extra.length || !/^\d+$/.test(seconds) || Number(seconds) < 1 || Number(seconds) > 28800) {
    throw new Error('Usage: node scripts/run-task-queue.mjs QUEUE_DIR [CONCURRENCY] [RUN_SECONDS] [INTEGRATION_WORKTREE]');
  }
  const result = await runQueue(queue, codexWorker, { concurrency: Number(concurrency), runSeconds: Number(seconds), integrationDir });
  console.log(JSON.stringify(result, null, 2));
  if (result.tasks.some(task => task.status !== 'ready') || result.integration?.some(entry => entry.status !== 'passed')) process.exitCode = 1;
}
