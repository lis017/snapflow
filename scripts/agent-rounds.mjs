import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runQueue } from './run-task-queue.mjs';
import { spawnStage, stageResult } from './stage-process.mjs';

const execute = promisify(execFile);
const prepare = fileURLToPath(new URL('./prepare-task-queue.mjs', import.meta.url));
const idPattern = /^[a-z][a-z0-9-]{0,63}$/u;
const checks = ['node-test', 'backend', 'frontend', 'common', 'registration'];
const kinds = ['normal', 'failure', 'boundary'];
const string = { type: 'string' };
const list = items => ({ type: 'array', items });
const object = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const schemas = {
  discover: object({ reason: string, tasks: list(object({ id: string, goal: string, scope: list(string) })) }),
  plan: object({
    steps: list(string),
    criteria: list(object({ kind: { type: 'string', enum: kinds }, check: { type: 'string', enum: checks }, expected: string })),
  }),
};
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const within = (path, root) => path === root || path.startsWith(root + '/');
const safePath = path => nonempty(path) && path.split('/').every(part =>
  part && part.toLowerCase() !== '.git' && !/[\\:<>\x22|?*\x00-\x1f]|[. ]$/u.test(part));
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();

export async function codexPlanner({ role, cwd, directory, name, prompt,
  binary = process.env.CODEX_SESSION_BINARY || 'codex', timeoutMs = 120_000,
}) {
  const schema = join(directory, name + '.schema.json');
  const output = join(directory, name + '.json');
  save(schema, schemas[role]);
  const windows = process.platform === 'win32' ? ['-c', 'windows.sandbox="unelevated"'] : [];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:OPENAI_API_KEY$|AZURE_OPENAI_API_KEY$|AWS_|GITHUB_TOKEN$|GH_TOKEN$)/i.test(key)));
  try {
    const child = spawnStage(binary, ['-a', 'never', 'exec', '--ephemeral',
      '--ignore-user-config', '--no-subagents', '--web-search', 'disabled', ...windows,
      '--sandbox', 'read-only', '--output-schema', schema, '--output-last-message', output, '-'],
    { cwd, env, stdio: ['pipe', 'ignore', 'ignore'] });
    const completion = stageResult(child, timeoutMs);
    child.stdin.on('error', () => { /* The child exit is reported by stageResult. */ });
    child.stdin.end(prompt, 'utf8');
    const result = await completion;
    if (result.timedOut) throw Object.assign(new Error('Planning stage timed out'), { code: 'timeout' });
    if (result.status !== 0) throw Object.assign(new Error('Planning stage failed'),
      { code: result.launchError ?? result.signal ?? result.status });
    return JSON.parse(readFileSync(output, 'utf8'));
  } catch (error) {
    throw new Error(name + ' Codex invocation failed (' + (error.code ?? error.signal ?? error.name) + ')');
  }
}

function validateDiscovery(discovery, scope, ignoreCase) {
  if (!nonempty(discovery?.reason) || !Array.isArray(discovery.tasks) || discovery.tasks.length > 3) {
    throw new Error('Discovery must give a reason and at most three tasks');
  }
  const ids = new Set();
  const owned = [];
  const pathKey = path => ignoreCase ? path.toLowerCase() : path;
  for (const task of discovery.tasks) {
    if (typeof task?.id !== 'string' || !idPattern.test(task.id) || ids.has(task.id) || !nonempty(task.goal)
      || !Array.isArray(task.scope) || !task.scope.length || !task.scope.every(path =>
        safePath(path) && scope.some(root => within(path, root))
        && !owned.some(other => within(pathKey(path), other) || within(other, pathKey(path))))) {
      throw new Error('Discovery returned an invalid, overlapping or out-of-scope task');
    }
    ids.add(task.id);
    owned.push(...task.scope.map(pathKey));
  }
}

function buildTask(task, plan, repairs) {
  if (!Array.isArray(plan?.steps) || !plan.steps.length || !plan.steps.every(nonempty)
    || !Array.isArray(plan.criteria) || plan.criteria.length !== kinds.length
    || !kinds.every(kind => plan.criteria.filter(row => row?.kind === kind
      && checks.includes(row.check) && nonempty(row.expected)).length === 1)) {
    throw new Error(task.id + ': subplan must provide steps and executable normal, failure and boundary criteria');
  }
  return {
    id: task.id, goal: task.goal, scope: task.scope, steps: plan.steps,
    author: 'round-worker', level: 'feature', roundDecision: true, dependencies: [], resources: [],
    requirements: [{ id: 'goal', text: task.goal }],
    criteria: plan.criteria.map(({ kind, check, expected }) => ({ id: kind, kind, check, expected, requirement: 'goal' })),
    budget: { workerSeconds: 600, tokens: 100_000, repairs, verificationSeconds: 300, verificationRuns: repairs + 1 },
  };
}

export async function runAgentRounds(config, outputParent, {
  cwd = process.cwd(), planner = codexPlanner, worker,
} = {}) {
  const { id, goal, scope, repairs = 1 } = config ?? {};
  if (typeof id !== 'string' || !idPattern.test(id) || !nonempty(goal) || goal.length > 4000
    || !Array.isArray(scope) || !scope.length || !scope.every(safePath)
    || !Number.isInteger(repairs) || repairs < 0 || repairs > 2) {
    throw new Error('Provide id, goal (at most 4000 characters), repository-relative scope, and optional repairs (0–2)');
  }
  const repo = git(cwd, 'rev-parse', '--show-toplevel');
  const base = git(repo, 'rev-parse', 'HEAD');
  const parent = realpathSync(outputParent);
  const outputGit = await execute('git', ['rev-parse', '--git-dir'], { cwd: parent, windowsHide: true })
    .then(() => true, error => { if (error.code === 128) return false; throw error; });
  if (outputGit) throw new Error('Choose an existing output directory outside Git repositories');
  const directory = join(parent, 'rounds-' + id);
  mkdirSync(directory);
  const planning = join(directory, 'planning');
  git(repo, 'worktree', 'add', '--detach', '-q', planning, base);
  const call = async (role, name, prompt) => {
    const result = await planner({ role, cwd: planning, directory, name, prompt });
    if (git(planning, 'rev-parse', 'HEAD') !== base || git(planning, 'status', '--porcelain')) {
      throw new Error('Planning worktree moved or changed');
    }
    return result;
  };

  const discovery = await call('discover', 'discovery', [
    'Read applicable AGENTS.md and inspect the repository entry points, existing tests and current behavior.',
    'Propose up to three independent, non-overlapping tasks that directly satisfy the goal. Combine dependent changes in one task.',
    'Keep scope inside the allowed paths, with explicit files where possible. Return no tasks with a concrete reason if blocked, out of scope, or already satisfied.',
    'Never edit files, perform external actions, or start agents.',
    JSON.stringify({ goal, scope, base }),
  ].join('\n'));
  const ignoreCase = await execute('git', ['config', '--type=bool', '--get', 'core.ignorecase'], { cwd: planning, windowsHide: true })
    .then(result => result.stdout.trim() === 'true', error => { if (error.code === 1) return false; throw error; });
  validateDiscovery(discovery, scope, ignoreCase);
  save(join(directory, 'discovery-receipt.json'), discovery);
  if (!discovery.tasks.length) return { status: 'no-tasks', directory, reason: discovery.reason };

  const tasks = [];
  for (const task of discovery.tasks) {
    const plan = await call('plan', 'plan-' + task.id, [
      'Independently inspect the repository and create a short implementation plan for this assigned task.',
      'Name real entry points and tests in steps. Use one concrete expected assertion for each normal, failure and boundary case.',
      'Choose a matching check for each case. node-test runs Node test discovery. Other checks use the repository verify script.',
      'Stay within the assigned scope. Never edit files, perform external actions, or start agents.',
      JSON.stringify({ goal, task, base }),
    ].join('\n'));
    tasks.push(buildTask(task, plan, repairs));
  }
  const manifest = join(directory, 'manifest.json');
  save(manifest, { id, base, tasks });
  const { stdout } = await execute(process.execPath, [prepare, manifest, directory], { cwd: repo, windowsHide: true });
  const { queue, tasks: prepared } = JSON.parse(stdout);
  const report = await runQueue(queue, worker, { concurrency: 1, runSeconds: 1800 });
  return { status: report.tasks.every(task => task.status === 'ready') ? 'candidates-ready' : 'blocked',
    directory, queue, worktrees: prepared, ...report };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [request, output, ...extra] = process.argv.slice(2);
  if (!request || !output || extra.length) {
    console.error('Usage: node scripts/agent-rounds.mjs REQUEST_JSON EXISTING_OUTPUT_PARENT');
    process.exitCode = 2;
  } else {
    try {
      const config = JSON.parse(readFileSync(request, 'utf8').replace(/^\uFEFF/u, ''));
      const result = await runAgentRounds(config, output);
      console.log(JSON.stringify(result, null, 2));
      if (result.status !== 'candidates-ready') process.exitCode = 1;
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
