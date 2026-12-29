import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [scope = 'all', ...extraArgs] = process.argv.slice(2);
if (extraArgs.length || !['all', 'backend', 'frontend'].includes(scope)) {
  console.error('Usage: node scripts/verify.mjs [backend|frontend]');
  process.exit(2);
}

const windows = process.platform === 'win32';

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

if (scope === 'all') run('scripts', 'node', ['--test', 'tests/diagnose-reminders.test.mjs']);

if (scope !== 'frontend') {
  const mavenArgs = ['--batch-mode', '--no-transfer-progress'];
  mavenArgs.push(...(scope === 'all' ? ['clean', 'verify'] : ['test']));
  if (windows) {
    run('backend', 'mvnw.cmd', mavenArgs);
  } else {
    run('backend', 'sh', ['./mvnw', ...mavenArgs]);
  }
}

if (scope !== 'backend') {
  if (scope === 'all') run('frontend', 'npm', ['ci', '--no-audit', '--no-fund']);
  run('frontend', 'node', ['scripts/train-device-dates.mjs', '--check']);
  run('frontend', 'node', ['scripts/evaluate-device-dates.mjs']);
  run('frontend', 'npm', ['run', 'typecheck']);
  run('frontend', 'npm', ['run', 'build']);
}
