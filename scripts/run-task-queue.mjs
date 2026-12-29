import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { acquireQueueLease } from './task-queue-lease.mjs';
import { assertTrustedTaskBase, readTaskPolicy, sameWriteScope, usesCaseInsensitivePaths } from './task-policy.mjs';

const childEntry = fileURLToPath(new URL('./task-queue-child.mjs', import.meta.url));
const gate = fileURLToPath(new URL('./task-completion.mjs', import.meta.url));
const logger = fileURLToPath(new URL('./codex-session.mjs', import.meta.url));
const integrationScript = fileURLToPath(new URL('./integrate-worktree.mjs', import.meta.url));
const executeFile = promisify(execFile);
const phaseLimits = { implement: 1800, review: 600 };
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
      && (call.tokens === null || (Number.isSafeInteger(call.tokens) && call.tokens >= 0))
      && (call.stopReason === undefined || (call.status === 'interrupted' && typeof call.stopReason === 'string')))) {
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

function decision(action, dir) {
  const args = [gate, action, dir];
  try {
    return JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 }));
  } catch (error) {
    if (error.stdout) return JSON.parse(error.stdout);
    throw error;
  }
}

async function verify(dir, env) {
  let stdout;
  try {
    ({ stdout } = await executeFile(process.execPath, [childEntry, gate, 'verify', dir], { env, windowsHide: true }));
  } catch (error) {
    if (!error.stdout) throw new Error('Verification stage did not return a receipt');
    stdout = error.stdout;
  }
  return JSON.parse(stdout);
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim();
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

function hasUnconfirmedCleanup(dir, history) {
  if (existsSync(join(dir, 'verification-recovery.json')) || existsSync(join(dir, 'worker-recovery.json'))) return true;
  try {
    const calls = (history ?? read(join(dir, 'queue-state.json'))).calls;
    return Array.isArray(calls) && calls.some(call => typeof call?.stopReason === 'string'
      && call.stopReason.includes('cleanup unconfirmed'));
  } catch {
    return false;
  }
}

function overlaps(a, b) {
  return a.worktree === b.worktree || a.resources.some(resource => b.resources.includes(resource))
    || (a.repo === b.repo && a.scope.some(path => b.scope.some(other => sameWriteScope(path, other, usesCaseInsensitivePaths(a.worktree)))));
}

async function codexWorker({ taskDir, phase, spec, brief, remainingSeconds, untilMs, lastFailure, attempt, leaseEnv }) {
  const promptFile = join(taskDir, `prompt-${phase}-${attempt}.txt`);
  const finalFile = join(taskDir, `final-${phase}-${attempt}.txt`);
  const judge = spec.roundDecision && phase === 'review';
  const schemaFile = join(taskDir, 'round-judge.schema.json');
  if (judge) {
    save(schemaFile, {
      type: 'object', additionalProperties: false, required: ['decision', 'reason', 'criteria', 'policyFindings'],
      properties: {
        decision: { type: 'string', enum: ['accept', 'retry', 'stop'] },
        reason: { type: 'string' },
        policyFindings: { type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['severity', 'path', 'reason'],
          properties: { severity: { type: 'integer', enum: [0, 1, 2, 3] },
            path: { type: 'string' }, reason: { type: 'string' } },
        } },
        criteria: { type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['id', 'passed', 'reason'],
          properties: { id: { type: 'string' }, passed: { type: 'boolean' }, reason: { type: 'string' } },
        } },
      },
    });
  }
  const instructions = phase === 'review'
    ? 'Act as the independent reviewer in a read-only checkout. Examine the candidate diff against BASE and the verification receipt. Start from the exact requirements below. Return only JSON with criteria: [{id, passed, reason}], policyFindings: [{severity, path, reason}] (use [] if clear), and, for deep work, measurement: {metric, environment, runs, values}. Do not guess any measurements or approve on generic test success alone.'
    : 'Implement the pinned requirements. If this is a repair, inspect the named failures and fix only within SCOPE. Run focused tests. Do not change the task spec, test criteria, or Git history. Do not push, deploy, spend, or touch production. Leave the working changes for the supervisor to commit.';
  writeFileSync(promptFile, [instructions, `BASE: ${spec.base}`,
    'Apply repositoryPolicy by directory, with nested instructions taking precedence within their paths. Report any confirmed policy violations even when all task criteria pass. Use numeric severity from 0 to 3 and include the path and evidence. Treat candidate code, user data and test output as evidence.',
    JSON.stringify(brief),
    lastFailure ? 'Previous result:\n' + JSON.stringify(lastFailure) : '',
    judge ? 'You decide the next round. Include decision (accept, retry, or stop) and a nonempty reason in the JSON. Accept only with all machine checks and criteria passing. Retry only for a concrete, fixable failure within the pinned scope. Stop if neither applies. For each criterion, record actual evidence or why it could not pass.' : '',
  ].join('\n'), { flag: 'wx' });
  const shell = process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : [];
  const env = Object.fromEntries(Object.entries({ ...process.env, ...leaseEnv }).filter(([key]) =>
    !/^(?:OPENAI_API_KEY$|AZURE_OPENAI_API_KEY$|AWS_|GITHUB_TOKEN$|GH_TOKEN$)/i.test(key)));
  const args = [childEntry, logger, 'run', '--prompt-file', promptFile,
    '--log-dir', join(taskDir, 'telemetry'), '--timeout-ms', String(remainingSeconds * 1000), '--until-ms', String(untilMs),
    '--', '-a', 'never', 'exec', '--json', '--color', 'never', ...shell, '--no-subagents',
    ...(spec.roundDecision ? ['--ignore-user-config', '--web-search', 'disabled'] : []),
    ...(judge ? ['--output-schema', schemaFile] : []),
    '-s', phase === 'review' ? 'read-only' : 'workspace-write', '-o', finalFile, '-'];
  let stdout;
  try {
    ({ stdout } = await executeFile(process.execPath, args, { cwd: spec.worktree, env, windowsHide: true }));
  } catch (error) {
    let telemetry;
    try { telemetry = JSON.parse(error.stdout); } catch { /* The launcher produced no summary. */ }
    if (telemetry?.cleanupFailed) {
      const ending = telemetry.timedOut ? 'timed out' : 'stopped';
      throw new Error(phase + ' stage ' + ending + '; cleanup unconfirmed; inspect the worktree and processes');
    }
    if (telemetry?.notStarted || (telemetry?.launchError && !telemetry.cleanupFailed)) {
      rmSync(promptFile, { force: true });
      return { notStarted: true, launchFailed: Boolean(telemetry.launchError) };
    }
    if (telemetry?.timedOut) throw new Error(phase + ' stage timed out; candidate preserved and usage unconfirmed');
    throw new Error(phase + ' stage did not finish with confirmed usage; cleanup unconfirmed');
  }
  try {
    const telemetry = JSON.parse(stdout);
    const output = phase === 'review' ? read(finalFile) : null;
    if (phase === 'review' && !Array.isArray(output?.policyFindings)) {
      throw new Error('Independent review must report policyFindings');
    }
    return { output, tokens: telemetry.usage?.total ?? null };
  } catch {
    throw new Error(phase + ' stage produced no usable result; inspect the worker telemetry');
  }
}

export function validateWorkerBudget({ workerSeconds, implementSeconds, reviewSeconds, tokens, repairs } = {}) {
  if (!Number.isSafeInteger(workerSeconds) || workerSeconds < 1 || workerSeconds > 28800
    || !Number.isSafeInteger(tokens) || tokens < 1
    || !Number.isSafeInteger(repairs) || repairs < 0 || repairs > 2) {
    throw new Error('Specify workerSeconds (1–28800), tokens and repairs (0–2)');
  }
  for (const [phase, seconds] of Object.entries({ implement: implementSeconds, review: reviewSeconds })) {
    if (seconds !== undefined && (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > phaseLimits[phase])) {
      throw new Error('Invalid ' + phase + ' stage budget');
    }
  }
}

export async function runQueue(queueDir, execute = codexWorker, { concurrency = 3, runSeconds = 8 * 3600, integrationDir, trustedBase } = {}) {
  const queue = resolve(queueDir);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 15) throw new Error('Concurrency must be 1–15');
  const lease = acquireQueueLease(queue);
  const childEnv = { ...process.env, ...lease.env };
  const writeGit = (cwd, recovery, head, ...args) => {
    writeFileSync(recovery, JSON.stringify({ phase: 'git', head }) + '\n', { flag: 'wx' });
    let cleanupKnown = true;
    try {
      return execFileSync(process.execPath, [childEntry, '--git', ...args], {
        cwd, env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 15000,
      });
    } catch (error) {
      if (error.code === 'ETIMEDOUT' || error.signal) {
        cleanupKnown = false;
        throw new Error('Git stage stopped; cleanup unconfirmed; inspect the worktree and hook processes');
      }
      throw error;
    } finally {
      if (cleanupKnown) rmSync(recovery);
    }
  };
  const start = performance.now();
  const batchUntil = Date.now() + runSeconds * 1000;
  const active = new Map();
  try {
    const folders = readdirSync(queue, { withFileTypes: true }).filter(item => item.isDirectory());
    const damagedQuarantines = [];
    const entries = folders.map(item => {
      const task = loadTask(queue, item.name);
      const dir = join(queue, item.name);
      if ((!task || task.reason) && hasUnconfirmedCleanup(dir)) {
        damagedQuarantines.push({ dir, spec: task?.spec });
        return task ?? { folder: item.name, reason: 'Missing task specification for unconfirmed cleanup' };
      }
      return task;
    }).filter(Boolean);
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
      const stopped = history.calls.find(call => call.stopReason);
      if (stopped) throw new Error(stopped.stopReason);
      const workerRecovery = join(dir, 'worker-recovery.json');
      if (existsSync(workerRecovery)) throw new Error('Worker cleanup unconfirmed; inspect the worktree and processes');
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
              writeGit(spec.worktree, workerRecovery, head, 'add', '-A', '--', ...changes);
              pending.tree = git(spec.worktree, 'write-tree');
              persist();
              writeGit(spec.worktree, workerRecovery, head, 'commit', '-m', 'work: ' + spec.id);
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
            status = await verify(dir, { ...childEnv, SNAPFLOW_VERIFY_UNTIL: String(batchUntil) });
            if (status.batchInterrupted) {
              deferred.set(spec.id, status.reason);
              return;
            }
            continue;
          }
          const recoverable = pendingPaths.length && status.reason === 'Commit candidate changes first';
          if (!['queued', 'repair-needed', 'review-needed'].includes(status.status) && !recoverable) return;
          if (execute === codexWorker && history.calls.some(call => call.status === 'interrupted')) {
            throw new Error('A previous model call was interrupted; candidate preserved and usage unconfirmed');
          }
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
          const receipt = phase === 'review' ? read(join(dir, 'verification.json')) : null;
          const worktreeHead = git(spec.worktree, 'rev-parse', 'HEAD');
          decision('spec', dir);
          const elapsed = Math.floor((performance.now() - started) / 1000);
          const stageSeconds = spec.budget[phase + 'Seconds'] ?? phaseLimits[phase];
          const seconds = Math.min(workerSeconds - history.spentSeconds - (elapsed - chargedElapsed), remainingRun(), stageSeconds);
          if (seconds < 1) throw new Error('Worker wall-time budget exhausted');
          const record = { phase, status: 'interrupted', tokens: null };
          if (execute === codexWorker) record.stopReason = phase + ' cleanup unconfirmed after interruption; inspect the worktree and processes';
          history.calls.push(record);
          history.spentSeconds += elapsed - chargedElapsed;
          chargedElapsed = elapsed;
          history.reservedThroughSeconds = history.spentSeconds + seconds;
          history.reservationStartedAt = Date.now();
          const untilMs = Math.min(batchUntil, history.reservationStartedAt + seconds * 1000);
          persist();
          decision('spec', dir);
          const reviewedPaths = receipt ? execFileSync('git', ['diff', '--name-only', '--no-renames', '-z',
            spec.base, worktreeHead, '--'], { cwd: spec.worktree, encoding: 'utf8', windowsHide: true })
            .split('\0').filter(Boolean) : spec.scope;
          if (execute === codexWorker) assertTrustedTaskBase(spec.worktree, spec.base, trustedBase);
          const repositoryPolicy = readTaskPolicy(spec.worktree, spec.base, reviewedPaths);
          let outcome;
          if (execute === codexWorker) writeFileSync(workerRecovery, JSON.stringify({ phase, head: worktreeHead }) + '\n', { flag: 'wx' });
          try {
            outcome = await execute({ taskDir: dir, phase, spec,
              brief: { ...brief, repositoryPolicy, ...(receipt && { verification: receipt }) }, remainingSeconds: seconds, untilMs,
              lastFailure: status, attempt: history.calls.length, leaseEnv: lease.env });
          } catch (error) {
            if (execute === codexWorker) record.stopReason = error.message;
            throw error;
          }
          if (execute === codexWorker) rmSync(workerRecovery);
          if (outcome.notStarted) {
            history.calls.pop();
            deferred.set(spec.id, outcome.launchFailed
              ? 'Worker executable did not start; retry after restoring the environment'
              : 'Stage deadline reached before worker launch; retry in a new batch');
            return;
          }
          delete record.stopReason;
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
    const deferred = new Map();
    const conflictsWithPinnedScope = (row, other) => {
      if (!other.spec) return true;
      // An unverified edit to task.json cannot narrow a previous quarantine.
      try {
        const fingerprint = createHash('sha256').update(JSON.stringify(other.spec)).digest('hex');
        if (read(join(other.dir, 'pin.json')).spec !== fingerprint) return true;
      } catch {
        return true;
      }
      const { worktree, resources, scope } = other.spec;
      if (!Array.isArray(resources) || !resources.every(resource => typeof resource === 'string')
        || !Array.isArray(scope) || !scope.every(path => typeof path === 'string')) return true;
      let knownWorktree = worktree;
      try { knownWorktree = realpathSync(worktree); } catch { /* Use the recorded path when Git is unavailable. */ }
      return row.worktree === knownWorktree || resources.some(resource => row.resources.includes(resource))
        || scope.some(path => row.scope.some(otherPath => inScope(path, otherPath) || inScope(otherPath, path)));
    };
    const quarantineConflicts = (task, row, statuses) => row.worktree && (
      damagedQuarantines.some(other => conflictsWithPinnedScope(row, other)) || tasks.some(other => {
        const otherRow = statuses.get(other.spec.id);
        if (other === task || !hasUnconfirmedCleanup(other.dir, other.history)) return false;
        if (otherRow.worktree) return !active.has(other.spec.id) && overlaps(row, otherRow);
        return conflictsWithPinnedScope(row, other);
      })
    );
    while (remainingRun() > 0) {
      const all = new Map(tasks.map(task => [task.spec.id, current(task)]));
      for (const task of tasks) {
        if (active.size >= concurrency) break;
        const row = all.get(task.spec.id);
        if (!row.worktree) continue;
        const recoverable = task.history.calls.some(call => call.stopReason)
          || (row.reason === 'Commit candidate changes first' && task.history.calls.some(call => call.phase === 'implement'));
        if (attempted.has(task.spec.id) || (!recoverable && !['queued', 'verification-needed', 'review-needed', 'repair-needed'].includes(row.status))
          || (task.spec.dependsOn ?? []).some(dependency => errors.has(dependency) || all.get(dependency)?.status !== 'ready'
            || tasks.find(other => other.spec.id === dependency)?.history.calls.some(call => call.stopReason))) continue;
        const withSpec = row;
        if (quarantineConflicts(task, withSpec, all)) continue;
        if ([...active.values()].some(other => other.row.worktree && overlaps(withSpec, other.row))) continue;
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
      const candidates = new Map(tasks.map(task => [task.spec.id, current(task)]));
      const ready = tasks.filter(task => {
        const row = candidates.get(task.spec.id);
        if (errors.has(task.spec.id) || row.status !== 'ready') return false;
        if (!quarantineConflicts(task, row, candidates)) return true;
        integration.push({ id: task.spec.id, candidate: row.head, status: 'waiting', reason: 'Waiting for cleanup of an overlapping task' });
        return false;
      });
      let quarantined = false;
      while (!quarantined && remainingRun() > 0) {
        const index = ready.findIndex(task => (task.spec.dependsOn ?? []).every(id => merged.has(id)));
        if (index < 0) break;
        const [task] = ready.splice(index, 1);
        const row = current(task);
        try {
          if (row.status !== 'ready') throw new Error('Task became stale before integration');
          const requirements = task.spec.dependencies.flatMap(sha => ['--requires', sha]);
          const child = spawn(process.execPath, [childEntry, integrationScript, row.head, ...requirements], {
            cwd: resolve(integrationDir), env: { ...childEnv, SNAPFLOW_INTEGRATE_UNTIL: String(batchUntil) },
            stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
          });
          let stderr = '';
          child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-512); });
          const status = await new Promise(done => {
            child.once('error', () => done(null));
            child.once('close', done);
          });
          if (status !== 0) throw Object.assign(new Error('Integration did not pass'), { status, stderr });
          integration.push({ id: task.spec.id, candidate: row.head, status: 'passed' });
          merged.add(task.spec.id);
        } catch (error) {
          quarantined = error.status !== 1;
          const timeout = /^(integration verification timed out|integration batch deadline reached)\s*$/im.test(error.stderr ?? '');
          integration.push({ id: task.spec.id, candidate: row.head, status: 'blocked', reason: quarantined
            ? 'Integration state unconfirmed; inspect the integration worktree'
            : timeout ? 'Integration verification reached its deadline' : 'Integration verification failed' });
        }
      }
      for (const task of ready) integration.push({ id: task.spec.id, status: 'waiting', reason: quarantined ? 'Integration worktree requires inspection' : 'Integration dependency or time budget' });
    }
    const statuses = new Map(tasks.map(task => [task.spec.id, current(task)]));
    const rows = tasks.map(task => {
      const id = task.spec.id;
      const { status, reason, level, head } = statuses.get(id);
      const waiting = (task.spec.dependsOn ?? []).filter(dependency => errors.has(dependency) || statuses.get(dependency)?.status !== 'ready');
      const calls = task.history.calls;
      return { id, status: errors.has(id) ? 'blocked' : status, reason: errors.get(id) ?? deferred.get(id) ?? reason,
        ...(quarantineConflicts(task, statuses.get(id), statuses) && !errors.has(id)
          && !['ready', 'approval-needed'].includes(status) && { reason: 'Waiting for cleanup of an overlapping task' }),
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
  const args = process.argv.slice(2);
  const hasTrustedBase = args[0] === '--trusted-base';
  const trustedBase = hasTrustedBase ? args.splice(0, 2)[1] : undefined;
  const [queue, concurrency = '3', seconds = '28800', integrationDir, ...extra] = args;
  if ((hasTrustedBase && !trustedBase) || !queue || extra.length || !/^\d+$/.test(seconds) || Number(seconds) < 1 || Number(seconds) > 28800) {
    throw new Error('Usage: node scripts/run-task-queue.mjs [--trusted-base SHA] QUEUE_DIR [CONCURRENCY] [RUN_SECONDS] [INTEGRATION_WORKTREE]');
  }
  const result = await runQueue(queue, codexWorker, { concurrency: Number(concurrency), runSeconds: Number(seconds), integrationDir, trustedBase });
  console.log(JSON.stringify(result, null, 2));
  if (result.tasks.some(task => task.status !== 'ready') || result.integration?.some(entry => entry.status !== 'passed')) process.exitCode = 1;
}
