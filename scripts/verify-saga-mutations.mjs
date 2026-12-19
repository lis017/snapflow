import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const [mode, snapshot, selectedCase, ...extra] = process.argv.slice(2);
if (!['baseline', 'candidate'].includes(mode) || extra.length ||
    (snapshot && snapshot !== 'worktree' && !/^[0-9a-f]{7,40}$/.test(snapshot))) {
  throw new Error('Usage: node scripts/verify-saga-mutations.mjs baseline|candidate [worktree|git-sha] [case]');
}
const ref = snapshot === 'worktree' ? undefined : snapshot;

const repo = fileURLToPath(new URL('../', import.meta.url));
const source = 'src/main/java/com/aiworkscheduler/saga/PaymentSaga.java';
const cases = [
  ['clean'],
  ['duplicate_receipt_advances', 'receipt.version() <= order.providerVersion()', 'receipt.version() < order.providerVersion()'],
  ['missing_cancellation_intent', '!order.cancelled()) throw new IllegalStateException', '!order.cancelled() && false) throw new IllegalStateException'],
  ['queued_capture_skipped', "'PENDING_CAPTURE','CAPTURE_IN_FLIGHT','REFUND_PENDING'", "'CAPTURE_IN_FLIGHT','REFUND_PENDING'"],
  ['retry_equality_skipped', 'retry_at <= :now', 'retry_at < :now'],
  ['batch_limit_ignored', '.param("limit", limit).query', '.param("limit", 100).query'],
  ['batch_tie_order_reversed', 'ORDER BY retry_at,id LIMIT', 'ORDER BY retry_at,id DESC LIMIT'],
  ['open_replay_amount_ignored', 'if (load(id, true).amount() != amount)', 'if (load(id, true).amount() != amount && false)'],
];
const selected = selectedCase ? cases.filter(([name]) => name === selectedCase) : cases;
if (!selected.length) throw new Error(`Unknown case: ${selectedCase}`);

function run(command, args, cwd = repo) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}

function requireSuccess(result) {
  if (result.status !== 0) throw new Error(result.stdout + result.stderr);
}

const tempRoot = realpathSync(tmpdir());
const tempPrefix = 'snapflow-saga-mutation-';
const temporary = mkdtempSync(join(tempRoot, tempPrefix));
try {
  const module = join(temporary, 'ops-saga');
  if (ref) {
    const archive = join(temporary, 'module.tar');
    requireSuccess(run('git', ['archive', '--format=tar', '-o', archive, ref, 'ops-saga']));
    requireSuccess(run('tar', ['-xf', archive, '-C', temporary]));
  } else {
    cpSync(join(repo, 'ops-saga', 'src'), join(module, 'src'), { recursive: true });
    cpSync(join(repo, 'ops-saga', 'pom.xml'), join(module, 'pom.xml'));
  }
  const javaFile = join(module, source);
  const original = readFileSync(javaFile, 'utf8');
  const checksum = (name) => {
    const result = run('git', ['hash-object', join(module, name)]);
    requireSuccess(result);
    return result.stdout.trim();
  };
  const sourceBlob = checksum(source);
  const testBlob = checksum('src/test/java/com/aiworkscheduler/saga/SagaDrillIT.java');
  const xmlFile = join(module, 'target', 'surefire-reports', 'TEST-com.aiworkscheduler.saga.SagaDrillIT.xml');
  let detected = 0;
  for (const [id, from, to] of selected) {
    if (from && original.split(from).length !== 2) throw new Error(`Expected one target for ${id}`);
    writeFileSync(javaFile, from ? original.replace(from, to) : original);
    rmSync(xmlFile, { force: true });
    const args = ['-f', join(module, 'pom.xml'), '-B', '--no-transfer-progress',
      '-Dtest=SagaDrillIT', '-Dsaga.lab.guarded=true', 'test'];
    const started = performance.now();
    const windows = process.platform === 'win32';
    const result = windows ? run('cmd.exe', ['/d', '/c', 'backend\\mvnw.cmd', ...args])
      : run('sh', ['backend/mvnw', ...args]);
    const elapsedMs = Math.round(performance.now() - started);
    const xml = existsSync(xmlFile) ? readFileSync(xmlFile, 'utf8') : '';
    const suite = xml.match(/<testsuite\b[^>]*>/)?.[0] ?? '';
    const passed = result.status === 0 && /\btests="1"/.test(suite) &&
      /\b(?:failures)="0"/.test(suite) && /\berrors="0"/.test(suite) && /\bskipped="0"/.test(suite);
    const assertion = xml.match(/<failure\b[^>]*type="(?:java\.lang\.AssertionError|org\.opentest4j\.AssertionFailedError)"[^>]*>/)?.[0];
    const killed = result.status === 1 && /\bfailures="1"/.test(suite) && /\berrors="0"/.test(suite) && Boolean(assertion);
    if ((!passed && !killed) || (id === 'clean' && !passed)) {
      throw new Error(`Invalid run ${mode}/${id}:\n${result.stdout}\n${result.stderr}`);
    }
    if (killed) detected++;
    console.log(JSON.stringify({ mode, id, outcome: id === 'clean' ? 'clean_pass' : killed ? 'detected' : 'survived',
      elapsedMs, sourceBlob, testBlob }));
  }
  if (!selectedCase) console.log(JSON.stringify({ mode, detected, total: cases.length - 1, sourceBlob, testBlob }));
  const expectedDetections = selected.filter(([id]) => id !== 'clean').length;
  if (mode === 'candidate' && detected !== expectedDetections) process.exitCode = 1;
} finally {
  const target = realpathSync(temporary);
  if (dirname(target) !== tempRoot || !basename(target).startsWith(tempPrefix)) {
    throw new Error('Refusing to remove a path outside the dedicated mutation directory');
  }
  rmSync(target, { recursive: true, force: true });
}
