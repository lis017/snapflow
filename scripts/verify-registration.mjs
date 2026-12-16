import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const jar = join(root, 'backend/target/backend-0.1.0-SNAPSHOT.jar');
const stamp = join(root, 'backend/target/acceptance-build.json');
const report = join(root, 'backend/target/registration-review.json');
const [mode = 'fast', ...extra] = process.argv.slice(2);
if (extra.length || !['fast', 'final'].includes(mode)) {
  console.error('Usage: node scripts/verify-registration.mjs [fast|final]');
  process.exit(2);
}

const digest = (data) => createHash('sha256').update(data).digest('hex');
function buildInputs() {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'backend'], {
    cwd: root, encoding: 'utf8',
  }).split('\0').filter(Boolean);
  const hashes = [...new Set([...files, 'scripts/verify.mjs', 'frontend/package.json', 'frontend/package-lock.json'])]
    .sort().map((path) => {
      const absolute = join(root, path);
      return [path, existsSync(absolute) ? digest(readFileSync(absolute)) : null];
    });
  const javaRelease = process.env.JAVA_HOME && join(process.env.JAVA_HOME, 'release');
  return digest(JSON.stringify([hashes, process.version, process.env.JAVA_HOME,
    javaRelease && existsSync(javaRelease) ? digest(readFileSync(javaRelease)) : null]));
}

function reusable(inputs) {
  if (!existsSync(jar) || !existsSync(stamp) ||
      !existsSync(join(root, 'frontend/node_modules/.package-lock.json'))) return false;
  try {
    const cached = JSON.parse(readFileSync(stamp, 'utf8'));
    return cached.inputs === inputs && cached.jar === digest(readFileSync(jar));
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') return false;
    throw error;
  }
}

const inputs = buildInputs();
const reuse = mode === 'fast' && reusable(inputs);
const stages = [];
let checks = [];
let browserSummary = false;
let failure = null;
const started = performance.now();

function run(name, script, args = [], capture = false) {
  const start = performance.now();
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (capture) {
    process.stdout.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    checks = (result.stdout ?? '').split(/\r?\n/).filter((line) => line.startsWith('PASS '));
    browserSummary = (result.stdout ?? '').split(/\r?\n/).includes('Registration acceptance: 5/5');
  }
  stages.push({ name, seconds: +((performance.now() - start) / 1000).toFixed(2), passed: result.status === 0 });
  if (result.error || result.status !== 0) {
    const cause = capture ? result.stderr?.split(/\r?\n/).find((line) => line.includes('AssertionError')) : null;
    throw new Error(cause ?? result.error?.message ?? name + ' failed with code ' + result.status);
  }
}

try {
  run(reuse ? 'frontend-checks' : 'common-checks', 'scripts/verify.mjs', reuse ? ['frontend'] : []);
  if (buildInputs() !== inputs) throw new Error('Build inputs changed during verification; rerun.');
  if (!reuse) writeFileSync(stamp, JSON.stringify({ inputs, jar: digest(readFileSync(jar)) }) + '\n');
  run('browser-registration', 'frontend/scripts/stats-acceptance.mjs', ['--registration'], true);
  if (checks.length !== 5 || !browserSummary) throw new Error('Registration acceptance did not report all five checks.');
} catch (error) {
  failure = error.message;
  process.exitCode = 1;
}

const result = {
  mode, backendReused: reuse, status: failure ? 'failed' : 'passed',
  seconds: +((performance.now() - started) / 1000).toFixed(2),
  stages, checks, failure,
};
if (existsSync(join(root, 'backend/target'))) writeFileSync(report, JSON.stringify(result, null, 2) + '\n');
console.log('ACCEPTANCE_RESULT ' + JSON.stringify(result));
