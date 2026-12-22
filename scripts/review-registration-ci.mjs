import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { criteria, reviewEvidence } from './registration-review-policy.mjs';

// Run after the common build in the same clean checkout.
const root = fileURLToPath(new URL('../', import.meta.url));
const target = new URL('../backend/target/', import.meta.url);
const expectedCommit = process.argv[2];
const started = performance.now();
const password = randomUUID();
const name = 'snapflow-review-' + randomUUID();

function command(program, args, env = process.env) {
  const result = spawnSync(program, args, { cwd: root, env, encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(`${program} ${args[0]} failed`);
  }
  return result.stdout.trim();
}

async function waitForDatabase(container) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const result = spawnSync('docker', ['exec', '-e', 'MYSQL_PWD', container, 'mysql', '-h127.0.0.1',
      '-uscheduler', 'snapflow_review', '-e', 'SELECT 1'], {
      env: { ...process.env, MYSQL_PWD: password }, stdio: 'ignore', timeout: 3000, windowsHide: true,
    });
    if (result.status === 0) return;
    await setTimeout(1000);
  }
  throw new Error('Disposable MySQL did not become ready');
}

function runBrowser(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['frontend/scripts/stats-acceptance.mjs', '--registration'], {
      cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout }));
  });
}

let commit;
let container;
let result;
try {
  commit = command('git', ['rev-parse', 'HEAD']);
  if (expectedCommit !== commit) throw new Error('Registration review must follow the common build on the same candidate');
  if (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== commit) throw new Error('Unexpected GitHub candidate SHA');
  if (command('git', ['status', '--porcelain'])) throw new Error('Registration review requires a clean checkout');
  if (!process.env.BROWSER_EXECUTABLE) throw new Error('Set BROWSER_EXECUTABLE to Chrome or Chromium');
  container = command('docker', ['run', '--rm', '-d', '--name', name,
    '-p', '127.0.0.1::3306', '-e', 'MYSQL_RANDOM_ROOT_PASSWORD=yes',
    '-e', 'MYSQL_DATABASE=snapflow_review', '-e', 'MYSQL_USER=scheduler',
    '-e', 'MYSQL_PASSWORD', 'mysql:8.4.13'], { ...process.env, MYSQL_PASSWORD: password });
  const port = /^127\.0\.0\.1:(\d+)$/.exec(command('docker', ['port', container, '3306/tcp']))?.[1];
  if (!port) throw new Error('Unexpected MySQL port binding');
  await waitForDatabase(container);

  const env = {
    ...process.env,
    DB_URL: `jdbc:mysql://127.0.0.1:${port}/snapflow_review`,
    DB_USERNAME: 'scheduler',
    DB_PASSWORD: password,
    ACCOUNT_REGISTRATION_ENABLED: 'true',
    REGISTRATION_TICKET: '',
    REGISTRATION_SCREENSHOT: '',
  };
  const { code, stdout } = await runBrowser(env);
  const lines = stdout.split(/\r?\n/);
  const completed = lines.includes('Registration acceptance: 5/5');
  const businessFailure = lines.some(line => line === 'REGISTRATION_FAILURE assertion'
    || line === 'REGISTRATION_FAILURE timeout');
  const startPrefix = 'REGISTRATION_CHECK_START ';
  const candidateResult = reviewEvidence({
    status: code === 0 && completed ? 'passed' : 'failed',
    stages: [{ name: 'common-checks', passed: true }, { name: 'browser-registration', passed: code === 0 && completed }],
    checks: lines.filter(line => line.startsWith('PASS ')),
    startedChecks: lines.filter(line => line.startsWith(startPrefix)).map(line => line.slice(startPrefix.length)),
  }, code === 0 || businessFailure ? code : null, null);
  if (command('git', ['rev-parse', 'HEAD']) !== commit || command('git', ['status', '--porcelain'])) {
    throw new Error('Candidate changed during the review');
  }
  result = candidateResult;
} catch (error) {
  result = { decision: 'reverify', reason: error.message,
    evidence: criteria.map(criterion => ({ ...criterion, status: 'not_run' })) };
} finally {
  if (container) {
    try {
      command('docker', ['stop', '-t', '5', container]);
    } catch (error) {
      result = { ...result, decision: 'reverify', reason: error.message };
    }
  }
}

const receipt = { commit, decision: result.decision, reason: result.reason,
  elapsedMs: Math.round(performance.now() - started), evidence: result.evidence };
const summary = [
  '### Registration acceptance review',
  '',
  `Candidate: \`${commit ?? 'unknown'}\` · Decision: **${receipt.decision}**`,
  '',
  receipt.reason,
  '',
  '| Criterion | Result |',
  '| --- | --- |',
  ...receipt.evidence.map(row => `| ${row.expected} | ${row.status} |`),
  '',
].join('\n');
mkdirSync(target, { recursive: true });
writeFileSync(new URL('registration-ci-review.json', target), JSON.stringify(receipt, null, 2) + '\n');
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
console.log(summary);
if (receipt.decision !== 'ready') process.exitCode = 1;
