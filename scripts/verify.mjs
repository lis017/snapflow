import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [requested = 'all', ...extraArgs] = process.argv.slice(2);
const registrationReview = requested === '--registration-review';
const scope = registrationReview ? 'all' : requested;
if (extraArgs.length || !['all', 'backend', 'frontend'].includes(scope)) {
  console.error('Usage: node scripts/verify.mjs [backend|frontend|--registration-review]');
  process.exit(2);
}

const windows = process.platform === 'win32';
const root = fileURLToPath(new URL('../', import.meta.url));
let candidate;
if (registrationReview) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  if (git('status', '--porcelain')) throw new Error('Registration review needs a clean checkout before building');
  candidate = git('rev-parse', 'HEAD');
}

function run(directory, command, args) {
  console.log(`\n[${directory}] ${command} ${args.join(' ')}`);
  const started = performance.now();

  const executable = windows ? 'cmd.exe' : command;
  // The cmd.exe arguments below come only from fixed commands in this script.
  const commandArgs = windows ? ['/d', '/c', command, ...args] : args;
  const result = spawnSync(executable, commandArgs, {
    cwd: fileURLToPath(new URL(`../${directory}/`, import.meta.url)),
    stdio: 'inherit',
  });

  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }

  const elapsed = ((performance.now() - started) / 1000).toFixed(2);
  const outcome = result.status === 0 ? 'passed' : `failed (${result.signal ?? result.status})`;
  console.log(`[${directory}] ${outcome} in ${elapsed}s`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (scope === 'all') run('scripts', 'node', ['--test', 'tests/risk-verification.test.mjs']);

if (scope === 'all') run('scripts', 'node', ['--test', 'tests/registration-review-policy.test.mjs',
  'tests/pilot-research.test.mjs',
  'tests/diagnose-reminders.test.mjs', 'tests/screenshot-table.test.mjs', 'tests/task-queue-isolation.test.mjs',
  'tests/stage-deadlines.test.mjs',
  'benchmarks/screenshot-table/release-check.test.mjs', 'tests/review-loop.test.mjs', 'tests/agent-rounds.test.mjs', 'tests/review-policy.test.mjs']);

if (scope !== 'frontend') {
  const mavenArgs = ['--batch-mode', '--no-transfer-progress'];
  mavenArgs.push(...(scope === 'all' ? ['clean', 'verify'] : ['test']));
  if (windows) {
    run('backend', 'mvnw.cmd', mavenArgs);
  } else {
    run('backend', 'sh', ['./mvnw', ...mavenArgs]);
  }
}

if (scope === 'all') {
  run('backend', 'java', ['../scripts/ci/CoreTestEvidence.java', 'target/surefire-reports']);
}

if (scope !== 'backend') {
  if (scope === 'all') run('frontend', 'npm', ['ci', '--no-audit', '--no-fund']);
  run('frontend', 'node', ['scripts/train-device-dates.mjs', '--check']);
  run('frontend', 'node', ['scripts/evaluate-device-dates.mjs']);
  run('frontend', 'npm', ['run', 'typecheck']);
  run('frontend', 'npm', ['run', 'build']);
}

if (registrationReview) {
  const script = fileURLToPath(new URL('./review-registration-ci.mjs', import.meta.url));
  const review = spawnSync(process.execPath, [script, candidate], { cwd: root, stdio: 'inherit' });
  if (review.error) throw review.error;
  process.exitCode = review.status ?? 1;
}
