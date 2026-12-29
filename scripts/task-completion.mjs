import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { runStage } from './stage-process.mjs';
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sameWriteScope, isTaskScopePath, usesCaseInsensitivePaths } from './task-policy.mjs';

const stageSource = new URL('./stage-process.mjs', import.meta.url);
const compatibility = new URL('./task-completion-compat.json', import.meta.url);
const source = fileURLToPath(import.meta.url);
const normalizedSource = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');

const checks = {
  diff: null,
  'node-test': ['--test'],
  backend: ['scripts/verify.mjs', 'backend'],
  frontend: ['scripts/verify.mjs', 'frontend'],
  common: ['scripts/verify.mjs'],
  registration: ['scripts/verify.mjs', '--registration-review'],
};
const vueChecks = {
  'vue-build': ['ops-vue/node_modules/vite/bin/vite.js', 'build', 'ops-vue'],
  'vue-activity': ['frontend/scripts/vue-activity.mjs', 'windowed', 'ops-vue/dist'],
};
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ref = /^[0-9a-f]{40}$/;
const id = /^[a-z][a-z0-9-]{0,63}$/;
const inScope = (path, scope) => path === scope || path.startsWith(scope + '/');
const relativeFile = path => typeof path === 'string' && path.split('/').every(part => part && part !== '.' && part !== '..')
  && !/[:\\\x00-\x1f]/u.test(path);

function must(condition, explanation) {
  if (!condition) throw new Error(explanation);
}

function git(cwd, ...args) {
  const call = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  must(call.status === 0, `git ${args[0]} failed`);
  return call.stdout;
}

function optional(path) {
  return existsSync(path) ? read(path) : null;
}

function atomic(path, value) {
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  renameSync(tmp, path);
}

function policy(worktree, scope, previousRevision) {
  const codex = process.env.CODEX_HOME || join(homedir(), '.codex');
  const directories = new Set(['.']);
  for (const path of scope) {
    for (let parent = path; parent !== '.'; parent = dirname(parent)) directories.add(parent);
  }
  const contents = [codex, ...[...directories].sort().map(dir => join(worktree, dir))].map(root => {
    const file = ['AGENTS.override.md', 'AGENTS.md'].find(name => {
      const path = join(root, name);
      return existsSync(path) && readFileSync(path, 'utf8').trim();
    });
    return file ? [file, readFileSync(join(root, file), 'utf8').replaceAll('\r\n', '\n')] : null;
  });
  if (previousRevision) {
    const previousSource = path => git(dirname(source), 'show', previousRevision + ':' + path).replaceAll('\r\n', '\n');
    const files = ['scripts/task-completion.mjs'];
    if (previousRevision !== 'cdc616237455815a982e581d5a5d4b4ae828297f') files.push('scripts/stage-process.mjs');
    return digest([...files.map(previousSource), contents]);
  }
  return digest([normalizedSource(source), normalizedSource(stageSource), contents]);
}

function supportsLegacyPin() {
  const migration = read(compatibility);
  return migration.gate === digest(normalizedSource(source))
    && migration.stage === digest(normalizedSource(stageSource));
}

function measurement(record) {
  return typeof record?.metric === 'string' && record.metric.trim()
    && typeof record.environment === 'string' && record.environment.trim()
    && Array.isArray(record.values) && record.values.length === record.runs
    && record.runs > 0 && record.values.every(Number.isFinite) && relativeFile(record.evidence);
}

function matchingMeasurement(record, worktree, revision) {
  if (!measurement(record)) return false;
  try {
    const evidence = JSON.parse(git(worktree, 'show', revision + ':' + record.evidence));
    return ['metric', 'environment', 'runs', 'values'].every(key => digest(evidence[key]) === digest(record[key]));
  } catch {
    return false;
  }
}

const vueStyle = 'ops-vue/src/style.css';
const quickPath = path => path === 'README.md' || path === 'docs/portfolio-ai-native.md' || path === vueStyle
  || (/^docs\/measurements\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.md$/u.test(path) && !path.endsWith('/agents.md'));

const riskChecks = [
  { check: 'registration', paths: [
    'backend/src/main/java/com/aiworkscheduler/campaign',
    'backend/src/main/java/com/aiworkscheduler/extraction',
    'frontend/src/Dashboard.tsx',
    'frontend/src/ExtractionForm.tsx',
  ] },
  { check: 'backend', paths: [
    'backend/src/main/java/com/aiworkscheduler/account',
    'backend/src/main/java/com/aiworkscheduler/reminder',
    'backend/src/main/resources/db/migration',
  ] },
  { check: 'frontend', paths: [
    'frontend/src/AccountSettings.tsx',
    'frontend/src/EmailReminderSettings.tsx',
    'frontend/src/ReminderInquiry.tsx',
  ] },
];

function checksForChange(paths, requested) {
  if (requested.includes('registration')) return [];
  const required = riskChecks.filter(rule => paths.some(path =>
    rule.paths.some(prefix => inScope(path, prefix)))).map(rule => rule.check);
  // The registration suite already runs the common backend and frontend checks.
  return required.includes('registration') ? ['registration'] : required;
}

function requireExecutableCriteria(spec, level) {
  must(level === 'quick' || ['normal', 'failure', 'boundary'].every(kind =>
    spec.criteria.some(row => row.kind === kind && row.check !== 'diff')),
  'Independent review requires executable normal, failure and boundary criteria');
}

export function validateTaskSpec(spec) {
  const requestedLevel = spec.level === undefined ? 'auto' : spec.level;
  must(id.test(spec.id) && typeof spec.goal === 'string' && spec.goal.trim()
    && typeof spec.author === 'string' && spec.author.trim() && ref.test(spec.base)
    && ['auto', 'quick', 'feature', 'deep', 'external'].includes(requestedLevel), 'Invalid task identity, level or base');
  must(Array.isArray(spec.requirements) && spec.requirements.length
    && spec.requirements.every(row => id.test(row.id) && typeof row.text === 'string' && row.text.trim())
    && new Set(spec.requirements.map(row => row.id)).size === spec.requirements.length, 'Invalid source requirements');
  must(Array.isArray(spec.criteria) && spec.criteria.length
    && spec.criteria.every(row => id.test(row.id) && Object.hasOwn(checks, row.check)
      && ['normal', 'failure', 'boundary'].includes(row.kind) && typeof row.expected === 'string' && row.expected.trim()
      && spec.requirements.some(req => req.id === row.requirement))
    && new Set(spec.criteria.map(row => row.id)).size === spec.criteria.length
    && spec.requirements.every(req => spec.criteria.some(row => row.requirement === req.id)), 'Requirement without an exact acceptance criterion');
  must(spec.level !== 'deep' || measurement(spec.baseline), 'Deep work needs a measured baseline before pinning');
  must(spec.roundDecision === undefined || (spec.roundDecision === true && spec.level === 'feature'
    && Array.isArray(spec.steps) && spec.steps.length && spec.steps.every(step => typeof step === 'string' && step.trim())),
  'Agent rounds require a feature task and implementation steps');
  must(Array.isArray(spec.scope) && spec.scope.length && spec.scope.every(isTaskScopePath), 'Use explicit repository-relative scope paths');
  let level = requestedLevel;
  if (level === 'auto' || level === 'quick') level = spec.scope.every(quickPath) ? 'quick' : 'feature';
  requireExecutableCriteria(spec, level);
  must(Array.isArray(spec.dependencies) && spec.dependencies.every(value => ref.test(value))
    && Array.isArray(spec.resources) && spec.resources.every(value => id.test(value))
    && (spec.dependsOn === undefined || (Array.isArray(spec.dependsOn) && spec.dependsOn.every(value => id.test(value) && value !== spec.id))),
  'Invalid dependencies or resource names');
  must(Number.isSafeInteger(spec.budget?.verificationSeconds) && spec.budget.verificationSeconds >= 1
    && spec.budget.verificationSeconds <= 3600 && Number.isSafeInteger(spec.budget.verificationRuns)
    && spec.budget.verificationRuns >= 1 && spec.budget.verificationRuns <= 5, 'Verification budget out of range');

  return level;
}

function context(directory) {
  const spec = read(join(directory, 'task.json'));
  const level = validateTaskSpec(spec);
  const worktree = realpathSync(spec.worktree);
  must(realpathSync(git(worktree, 'rev-parse', '--show-toplevel').trim()) === worktree, 'Expected exact Git worktree root');
  const repo = git(worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim();
  must(!directory.startsWith(worktree + sep) && directory !== worktree, 'Store receipts outside the editable worktree');
  const head = git(worktree, 'rev-parse', 'HEAD').trim();
  const branch = git(worktree, 'branch', '--show-current').trim();
  must(!['main', 'master', 'public-main'].includes(branch), 'Use a dedicated task branch or detached checkout');
  must(spec.level !== 'deep' || matchingMeasurement(spec.baseline, worktree, spec.base),
    'Deep work needs matching baseline evidence at the base commit');
  const currentPolicy = policy(worktree, spec.scope);
  const pinned = { spec: digest(spec), policy: currentPolicy, base: spec.base, worktree, branch };
  const previous = optional(join(directory, 'pin.json'));
  if (previous && previous.policy !== pinned.policy
    && digest({ ...pinned, policy: previous.policy }) === digest(previous)
    && !spec.roundDecision && supportsLegacyPin()
    && ['81cf89769a111f0e5985002f43662ba8000bdbcd', 'cdc616237455815a982e581d5a5d4b4ae828297f']
      .some(revision => previous.policy === policy(worktree, spec.scope, revision))) pinned.policy = previous.policy;
  const binding = digest([pinned, head]);
  return { spec, worktree, repo, head, pinned, binding, level };
}

function candidate(context) {
  const { spec, worktree, head } = context;
  const branch = git(worktree, 'branch', '--show-current').trim();
  must(!['main', 'master', 'public-main'].includes(branch), 'Use a dedicated task branch or detached checkout');
  must(!git(worktree, 'status', '--porcelain'), 'Commit candidate changes first');
  must(git(worktree, 'merge-base', spec.base, head).trim() === spec.base, 'Candidate does not include its pinned base');
  for (const dependency of spec.dependencies) {
    must(git(worktree, 'merge-base', dependency, head).trim() === dependency, 'Missing prerequisite commit');
  }
  const raw = git(worktree, 'diff', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '-z', spec.base, head, '--');
  const records = raw.slice(0, -1).split('\0');
  must(raw.endsWith('\0') && records.length % 2 === 0, 'Missing or incomplete candidate diff');
  const paths = records.filter((_, index) => index % 2 === 1);
  must(paths.every(name => spec.scope.some(scope => inScope(name, scope))), 'Candidate edits outside the approved scope');
  const quick = paths.every((path, index) => quickPath(path)
    && /^:100644 100644 [0-9a-f]{40} [0-9a-f]{40} M$/u.test(records[index * 2]));
  return { paths, quick };
}

async function assess(directory, action = 'status') {
  const info = context(directory);
  const { spec, worktree, repo, head, pinned, binding } = info;
  let level = info.level;
  const report = (status, reason, extra) => ({ id: spec.id, status, reason, head, repo, scope: spec.scope,
    resources: spec.resources, worktree, level, ...extra });
  if (action === 'pin') {
    must(head === spec.base && !git(worktree, 'status', '--porcelain'), 'Pin before editing the clean baseline');
    writeFileSync(join(directory, 'pin.json'), JSON.stringify({ ...pinned, policyReviewVersion: 1 }, null, 2) + '\n', { flag: 'wx' });
    return report('queued', 'Task, scope and policy pinned');
  }
  const pin = optional(join(directory, 'pin.json'));
  const { policyReviewVersion, ...originalPin } = pin ?? {};
  must(pin && (policyReviewVersion === undefined || policyReviewVersion === 1) && digest(originalPin) === digest(pinned), 'Task spec, worktree or active policy changed after pinning');
  if (spec.level === 'external') return report('approval-needed', 'External or destructive execution needs separate user approval');
  const current = optional(join(directory, 'verification.json'));
  if (existsSync(join(directory, 'worker-recovery.json'))) {
    return report('blocked', 'Worker cleanup unconfirmed; inspect the worktree and processes');
  }
  const recovery = join(directory, 'verification-recovery.json');
  if (existsSync(recovery)) return report('blocked', 'Verification cleanup unconfirmed; inspect the worktree and processes');
  if (git(worktree, 'status', '--porcelain')) return report('blocked', 'Commit candidate changes first');
  for (const dependency of spec.dependencies) {
    if (git(worktree, 'merge-base', dependency, head).trim() !== dependency) {
      return report('blocked', 'Missing prerequisite commit in the worktree');
    }
  }
  if (action !== 'verify' && head === spec.base) return report('queued', 'Waiting for a committed candidate');
  const { paths, quick } = candidate(info);
  if (level === 'quick' && !quick) level = 'feature';
  requireExecutableCriteria(spec, level);
  const requested = spec.criteria.map(row => row.check);
  const selected = [...new Set(['diff', ...requested, ...checksForChange(paths, requested),
    ...(paths.includes(vueStyle) ? Object.keys(vueChecks) : []),
  ])];
  let receipt = current;
  if (action === 'verify') {
    const attempts = (current?.attempts ?? 0) + 1;
    if (attempts > spec.budget.verificationRuns) return report('blocked', 'Verification retry budget exhausted');
    const batchRemaining = Number(process.env.SNAPFLOW_VERIFY_UNTIL ?? Infinity) - Date.now();
    const budgetMs = spec.budget.verificationSeconds * 1000;
    const batchLimited = batchRemaining <= budgetMs;
    const expires = performance.now() + Math.min(budgetMs, batchRemaining);
    // An interrupted verifier must leave evidence even if it never writes a receipt.
    writeFileSync(recovery, JSON.stringify({ head, pid: process.pid }) + '\n', { flag: 'wx' });
    let cleanupKnown = true;
    try {
      const observations = [];
      for (const name of selected) {
        const countTests = spec.roundDecision && name === 'node-test';
        const args = countTests ? ['--test', '--test-reporter=tap'] : checks[name] ?? vueChecks[name];
        const started = performance.now();
        const remaining = Math.floor(expires - started);
        const env = { ...process.env };
        if (countTests) delete env.NODE_TEST_CONTEXT;
        let tapTail = '';
        const onStdout = countTests ? chunk => { tapTail = (tapTail + chunk).slice(-1024); } : undefined;
        cleanupKnown = remaining <= 0;
        const run = remaining <= 0 ? { timedOut: true } :
          await runStage(args ? process.execPath : 'git', args ?? ['diff', '--check', spec.base, head, '--'],
            { cwd: worktree, env, onStdout }, remaining);
        cleanupKnown = !run.cleanupFailed;
        if (run.timedOut && batchLimited && !run.cleanupFailed) {
          if (!observations.length) {
            return report('verification-needed', 'Batch deadline reached; retry verification in a new batch', { batchInterrupted: true });
          }
          observations.push({ name, status: 'batch-interrupted', elapsedMs: 0 });
          break;
        }
        const passedTests = countTests ? Number([...tapTail.matchAll(/^# pass (\d+)\r?$/gmu)].at(-1)?.[1] ?? 0) : undefined;
        const status = run.cleanupFailed ? 'cleanup-unconfirmed' : run.timedOut ? 'timeout'
          : run.launchError || run.status === null || (run.status === 0 && passedTests === 0) ? 'environment'
          : run.status === 0 ? 'passed' : 'failed';
        observations.push({ name, status, elapsedMs: Math.round(performance.now() - started),
          ...(countTests && { passedTests }) });
        if (status !== 'passed') break;
      }
      candidate(info);
      must(context(directory).binding === binding, 'Candidate or policy moved during verification');
      receipt = { binding, head, attempts, observations };
      atomic(join(directory, 'verification.json'), receipt);
    } finally {
      if (cleanupKnown) rmSync(recovery);
    }
  }
  if (receipt?.binding !== binding) return report('verification-needed', 'Current candidate has no matching verification receipt');
  if (existsSync(recovery)) return report('blocked', 'Verification cleanup unconfirmed; inspect the worktree and processes');
  if (receipt.observations.some(row => row.status === 'cleanup-unconfirmed')) {
    return receipt.attempts >= spec.budget.verificationRuns
      ? report('blocked', 'Verification retry budget exhausted')
      : report('verification-needed', 'Run verification again after confirming process cleanup');
  }
  if (receipt.observations.some(row => row.status === 'batch-interrupted')) {
    return receipt.attempts >= spec.budget.verificationRuns
      ? report('blocked', 'Verification retry budget exhausted')
      : report('verification-needed', 'Batch deadline reached; retry verification in a new batch', { batchInterrupted: true });
  }
  if (receipt.observations.some(row => row.status === 'timeout')) {
    return report('blocked', 'Verification stage timed out; inspect the check and its budget');
  }
  if (receipt.observations.some(row => row.status === 'environment')) return report('blocked', 'Verification command could not finish within its environment or budget');
  const failedCheck = receipt.observations.some(row => row.status === 'failed');
  if (failedCheck && !spec.roundDecision) {
    return report(receipt.attempts >= spec.budget.verificationRuns ? 'blocked' : 'repair-needed',
      'A verification failed', { checks: receipt.observations });
  }
  must(failedCheck || selected.every(name =>
    receipt.observations.some(row => row.name === name && row.status === 'passed')), 'Missing passing machine check');
  if (level === 'quick') return report('ready', 'Low-risk candidate cleared applicable verification');
  const review = optional(join(directory, 'review.json'));
  if (review?.binding !== binding || (spec.roundDecision && review.verificationAttempt !== receipt.attempts)
    || typeof review.reviewer !== 'string' || !review.reviewer.trim()
    || review.reviewer.trim().toLowerCase() === spec.author.trim().toLowerCase()
    || !Array.isArray(review.criteria) || review.criteria.length !== spec.criteria.length
    || !spec.criteria.every(c => review.criteria.filter(row => row.id === c.id && typeof row.passed === 'boolean'
      && typeof row.reason === 'string' && row.reason.trim()).length === 1)) {
    return report('review-needed', 'A separate review matching every criterion and the current candidate is required');
  }
  const policyFindings = policyReviewVersion === undefined ? review.policyFindings ?? [] : review.policyFindings;
  if (!Array.isArray(policyFindings) || policyFindings.some(row => !row
    || !Number.isInteger(row.severity) || row.severity < 0 || row.severity > 3
    || !isTaskScopePath(row.path) || typeof row.reason !== 'string' || !row.reason.trim())) {
    return report('review-needed', 'Independent review returned invalid repository policy findings');
  }
  const blockingPolicy = policyFindings.filter(row => row.severity <= 1);
  if (blockingPolicy.length) {
    return report('repair-needed', 'Independent review found blocking repository policy violations', { blockingPolicy });
  }
  if (spec.roundDecision) {
    const failedCriteria = review.criteria.filter(row => !row.passed);
    if (!['accept', 'retry', 'stop'].includes(review.decision) || typeof review.reason !== 'string' || !review.reason.trim()
      || (review.decision === 'accept' && (failedCheck || failedCriteria.length))
      || (review.decision === 'retry' && !failedCheck && !failedCriteria.length)) {
      return report('review-needed', 'Round decision must match the checks and criteria');
    }
    if (review.decision === 'stop') return report('blocked', 'Independent judge stopped the round', { decisionReason: review.reason });
    if (review.decision === 'retry') {
      return report(receipt.attempts >= spec.budget.verificationRuns ? 'blocked' : 'repair-needed',
        receipt.attempts >= spec.budget.verificationRuns ? 'Verification retry budget exhausted' : 'Independent judge requested another round',
        { decisionReason: review.reason, failedCriteria, checks: receipt.observations });
    }
  }
  if (review.criteria.some(row => !row.passed)) return report('repair-needed', 'Independent review found a criterion that needs work',
    { failedCriteria: review.criteria.filter(row => !row.passed) });
  if (spec.level === 'deep' && (!matchingMeasurement(review.measurement, worktree, head) || review.measurement.metric !== spec.baseline.metric
    || review.measurement.environment !== spec.baseline.environment || review.measurement.runs !== spec.baseline.runs)) {
    return report('review-needed', 'Missing comparable post-change measurement');
  }
  return report('ready', 'Selected checks and candidate-bound review passed');
}

async function evaluate(directory, action) {
  try {
    return await assess(realpathSync(directory), action);
  } catch (error) {
    return { id: directory.split(/[\\/]/).at(-1), status: 'blocked', reason: error.message };
  }
}

function conflicts(left, right) {
  return left.worktree === right.worktree || left.resources.some(resource => right.resources.includes(resource))
    || (left.repo === right.repo && left.scope.some(a => right.scope.some(b => sameWriteScope(a, b, usesCaseInsensitivePaths(left.worktree)))));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, where] = process.argv.slice(2);
  if (!where || !['pin', 'verify', 'status', 'batch', 'spec'].includes(action) || process.argv.length !== 4) {
    console.error('Usage: node scripts/task-completion.mjs pin|verify|status|spec TASK_DIR | batch QUEUE_DIR');
    process.exitCode = 2;
  } else if (action === 'batch') {
    const tasks = await Promise.all(readdirSync(where, { withFileTypes: true }).filter(item => item.isDirectory())
      .map(item => evaluate(join(where, item.name), 'status')));
    const next = [];
    for (const task of tasks.filter(row => row.status === 'queued')) {
      if (next.length < 15 && !next.some(other => conflicts(task, other))) next.push(task);
    }
    console.log(JSON.stringify({ tasks: tasks.map(({ id, status, reason, level }) => ({ id, status, reason, level })),
      next: next.map(task => task.id) }));
  } else if (action === 'spec') {
    const info = context(realpathSync(where));
    const { policyReviewVersion, ...originalPin } = read(join(where, 'pin.json'));
    must((policyReviewVersion === undefined || policyReviewVersion === 1)
      && digest(originalPin) === digest(info.pinned), 'Task spec or policy changed');
    const { goal, requirements, criteria, scope, budget, baseline, steps } = info.spec;
    console.log(JSON.stringify({ goal, requirements, criteria, scope, budget, level: info.level, baseline, steps }, null, 2));
  } else {
    const result = await evaluate(resolve(where), action);
    console.log(JSON.stringify(result));
    if (!['ready', 'queued'].includes(result.status)) process.exitCode = 1;
}
}
