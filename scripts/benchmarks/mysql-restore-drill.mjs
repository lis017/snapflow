import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const mode = process.argv[2];
if (!['baseline', 'positioned'].includes(mode)) {
  throw new Error('Usage: node scripts/benchmarks/mysql-restore-drill.mjs baseline|positioned');
}

const migrationDirectory = new URL('../../backend/src/main/resources/db/migration/', import.meta.url);
const migrations = readdirSync(migrationDirectory)
  .filter((name) => /^V\d+__.*\.sql$/.test(name))
  .sort((a, b) => Number(a.match(/^V(\d+)/)[1]) - Number(b.match(/^V(\d+)/)[1]))
  .map((name) => readFileSync(new URL(name, migrationDirectory), 'utf8'));
const runId = `snapflow-restore-${randomUUID().slice(0, 12)}`;
const containers = [];
let archive;
const image = 'mysql:8.4.13';
const database = 'snapflow_restore';
const reminderInsert = `INSERT INTO email_reminder
  (campaign_id, recipient, kind, event_date, scheduled_at, next_attempt_at, delivery_key, campaign_name, state)
  VALUES (101, 'restore@example.invalid', 'VISIT', '2027-01-02', 12000, 12000,
    '00000000-0000-4000-8000-000000000101', 'Seed campaign', 'PENDING');`;

function docker(args, input, env = process.env) {
  return execFileSync('docker', args, { input, encoding: 'utf8', timeout: 30000,
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

function client(container, command, args, input) {
  return docker(['exec', '-i', container, 'sh', '-c',
    'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec "$@"', 'sh', command, ...args], input);
}

function sql(container, statement) {
  return client(container, 'mysql', ['--protocol=tcp', '-h127.0.0.1', '-uroot', '-NB'], statement).trim();
}

async function startContainer(role) {
  const name = `${runId}-${role}`;
  docker(['run', '--pull=never', '-d', '--network=none', '--name', name, '-e',
    'MYSQL_ROOT_PASSWORD', image, '--log-bin=snapflow-bin', '--binlog-format=ROW'],
  undefined, { ...process.env, MYSQL_ROOT_PASSWORD: randomUUID() });
  containers.push(name);
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      if (sql(name, 'SELECT 1;') === '1') return name;
    } catch {
      await setTimeout(500);
    }
  }
  throw new Error(`MySQL did not start in ${name}`);
}

function readState(container) {
  const [campaign101, campaign102, campaign103, reminder, audit] = sql(container, `USE ${database};
    SELECT COALESCE((SELECT status FROM campaign WHERE id=101), '-');
    SELECT COALESCE((SELECT status FROM campaign WHERE id=102), '-');
    SELECT COUNT(*) FROM campaign WHERE id=103;
    SELECT COALESCE((SELECT state FROM email_reminder WHERE campaign_id=101), '-');
    SELECT COUNT(*) FROM campaign_audit WHERE campaign_id=101 AND action='STATUS_CHANGED';`).split(/\r?\n/);
  return { campaign101, campaign102, campaign103: Number(campaign103), reminder, audit: Number(audit) };
}

function coordinates(container) {
  const [file, position] = sql(container, 'SHOW BINARY LOG STATUS;').split('\t');
  return { file, position: Number(position) };
}

function replayRange(files, start, end) {
  const first = files.indexOf(start.file);
  const last = files.indexOf(end.file);
  const segment = files.slice(first, last + 1);
  const fileNumbers = segment.map((name) => Number(/^snapflow-bin\.(\d+)$/.exec(name)?.[1]));
  if (first < 0 || last < first || !Number.isSafeInteger(start.position) || start.position < 4
      || !Number.isSafeInteger(end.position) || end.position < 4
      || (first === last && start.position >= end.position)
      || fileNumbers.some((number, index) => number !== fileNumbers[0] + index)) {
    throw new Error('Recovery requires a contiguous binary log range and valid coordinates');
  }

  return execFileSync('mysqlbinlog', [`--start-position=${start.position}`,
    `--stop-position=${end.position}`, ...segment.map((file) => join(archive, file))],
  { encoding: 'utf8', timeout: 30000, windowsHide: true });
}

try {
  const source = await startContainer('source');
  const target = await startContainer('target');
  sql(source, `CREATE DATABASE ${database}; USE ${database};
    ${migrations.join('\n')}
    INSERT INTO app_user (id, email, password_hash) VALUES (10, 'restore@example.invalid', 'fixture-only');
    INSERT INTO campaign (id, owner_id, name, status) VALUES (101, 10, 'Seed campaign', 'APPLIED');
    ${reminderInsert}`);
  const dump = client(source, 'mysqldump', ['--protocol=tcp', '-h127.0.0.1', '-uroot',
    '--single-transaction', '--source-data=2', '--set-gtid-purged=OFF', '--databases', database]);
  const [, startFile, startPosition] = /SOURCE_LOG_FILE='([^']+)', SOURCE_LOG_POS=(\d+)/.exec(dump) ?? [];
  sql(source, `USE ${database};
    START TRANSACTION;
      UPDATE campaign SET status='SELECTED' WHERE id=101;
      UPDATE email_reminder SET state='SENT' WHERE campaign_id=101;
      INSERT INTO campaign_audit (owner_id,campaign_id,action,before_status,after_status,occurred_at)
        VALUES (10,101,'STATUS_CHANGED','APPLIED','SELECTED',1000);
    COMMIT;
    FLUSH BINARY LOGS;
    FLUSH BINARY LOGS;
    INSERT INTO campaign (id, owner_id, name, status) VALUES (102, 10, 'New campaign', 'APPLIED');`);
  const cutoff = coordinates(source);
  const expected = readState(source);
  sql(source, `USE ${database};
    START TRANSACTION;
      DELETE FROM email_reminder WHERE campaign_id=101;
      DELETE FROM campaign WHERE id=101;
    COMMIT;
    INSERT INTO campaign (id, owner_id, name, status) VALUES (103, 10, 'After incident', 'APPLIED');`);
  const afterIncident = readState(source);
  if (expected.campaign101 !== 'SELECTED' || expected.campaign102 !== 'APPLIED'
      || expected.reminder !== 'SENT' || expected.audit !== 1
      || afterIncident.campaign101 !== '-' || afterIncident.campaign103 !== 1) {
    throw new Error('The fixture did not reproduce the intended recovery boundary');
  }
  let replay;
  let fullReplay;
  if (mode === 'positioned') {
    archive = mkdtempSync(join(tmpdir(), 'snapflow-restore-logs-'));
    const files = sql(source, 'SHOW BINARY LOGS;').split(/\r?\n/).map((line) => line.split('\t')[0]);
    for (const file of files) {
      if (!/^snapflow-bin\.\d+$/.test(file)) throw new Error('Unexpected file in the binary log inventory');
      docker(['cp', `${source}:/var/lib/mysql/${file}`, join(archive, file)]);
    }
    const start = { file: startFile, position: Number(startPosition) };
    const missing = files.find((_, index) => index === files.indexOf(start.file) + 1);
    try {
      replayRange(files.filter((file) => file !== missing), start, cutoff);
      throw new Error('The recovery accepted a missing intermediate log');
    } catch (error) {
      if (!error.message.startsWith('Recovery requires')) throw error;
    }
    replay = replayRange(files, start, cutoff);
    fullReplay = replayRange(files, start, coordinates(source));
  }
  docker(['stop', source]);
  for (let repeat = 1; repeat <= 3; repeat++) {
    sql(target, `DROP DATABASE IF EXISTS ${database};`);
    const startedAt = performance.now();
    sql(target, dump);
    if (replay) sql(target, replay);
    const restored = readState(target);
    const lostCommits = Number(restored.campaign102 !== expected.campaign102)
      + Number(restored.campaign101 !== expected.campaign101
        || restored.reminder !== expected.reminder || restored.audit !== expected.audit);
    const matches = Object.keys(expected).every((key) => restored[key] === expected[key]);
    if (restored.campaign101 === '-' || restored.campaign103 !== 0
        || matches !== Boolean(replay) || lostCommits !== (replay ? 0 : 2)) {
      throw new Error(`Unexpected ${mode} result: ${JSON.stringify(restored)}`);
    }
    process.stdout.write(JSON.stringify({ mode, image, repeat, elapsedMs: Math.round(performance.now() - startedAt),
      lostCommits, matches, expected, restored }) + '\n');
  }
  if (fullReplay) {
    sql(target, `DROP DATABASE ${database};`);
    sql(target, dump);
    sql(target, fullReplay);
    const restored = readState(target);
    if (restored.campaign101 !== '-' || restored.campaign103 !== 1
        || !Object.keys(afterIncident).every((key) => restored[key] === afterIncident[key])) {
      throw new Error('The full-replay control did not reproduce the incident');
    }
    process.stdout.write(JSON.stringify({ mode: 'unbounded-control', missingIntermediateLogRejected: true,
      restored }) + '\n');
  }
} finally {
  if (archive) {
    for (const file of readdirSync(archive)) unlinkSync(join(archive, file));
    rmdirSync(archive);
  }
  for (const name of containers.reverse()) docker(['rm', '-fv', name]);
}
