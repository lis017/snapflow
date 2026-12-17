import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const root = new URL('../', import.meta.url);
const migrationFiles = [
  'V1__accounts_and_campaigns.sql',
  'V2__email_reminders.sql',
  'V3__campaign_registration_time.sql',
  'V4__account_credential_version.sql',
  'V5__campaign_registration_key.sql',
  'V6__campaign_schedule_indexes.sql',
];
const migrations = await Promise.all(migrationFiles.map((name) =>
  readFile(new URL('backend/src/main/resources/db/migration/' + name, root), 'utf8')));
const seed = await readFile(new URL('docs/measurements/evidence/mysql-schedule-fixture.sql', root), 'utf8');
const image = 'mysql:8.4.13';
const container = 'snapflow-write-bench-' + randomUUID().slice(0, 8);
const password = randomBytes(20).toString('hex');
const environment = { ...process.env, MYSQL_ROOT_PASSWORD: password, MYSQL_PWD: password };
const batchSize = 500;
const warmupPairs = 2;
const samplePairs = 12;
const migrationsToMeasure = 5;

function docker(args, input) {
  const result = spawnSync('docker', args, {
    env: environment, input, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 120000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Docker command failed.');
  return result.stdout.trim();
}

function sql(input) {
  return docker(['exec', '-i', '-e', 'MYSQL_PWD', container, 'mysql', '--batch', '--raw',
    '--skip-column-names', '-uroot'], input);
}

const procedures = `
DELIMITER //
CREATE PROCEDURE write_batch(IN operation VARCHAR(8), IN batch_size INT)
BEGIN
  DECLARE n INT DEFAULT 1;
  DECLARE started DATETIME(6);
  SET started = SYSDATE(6);
  WHILE n <= batch_size DO
    START TRANSACTION;
    IF operation = 'insert' THEN
      INSERT INTO campaign (owner_id, name, status, visit_date, review_due_date, reapply_date,
                            registered_at, registration_key, registration_fingerprint)
      VALUES (1, RPAD(CONCAT('write-bench-', n), 120, 'x'), 'APPLIED',
              DATE_ADD('2027-01-01', INTERVAL MOD(n, 31) DAY),
              DATE_ADD('2027-02-01', INTERVAL MOD(n, 28) DAY),
              DATE_ADD('2027-03-01', INTERVAL MOD(n, 31) DAY),
              1798761600, LPAD(n, 36, '0'), REPEAT('a', 64));
    ELSE
      UPDATE campaign SET name = RPAD(CONCAT('write-bench-', n), 120, 'x'), status = 'APPLIED',
                          visit_date = DATE_ADD('2027-01-01', INTERVAL MOD(n, 31) DAY),
                          review_due_date = DATE_ADD('2027-02-01', INTERVAL MOD(n, 28) DAY),
                          reapply_date = DATE_ADD('2027-03-01', INTERVAL MOD(n, 31) DAY)
      WHERE id = n AND owner_id = 1;
    END IF;
    COMMIT;
    SET n = n + 1;
  END WHILE;
  SELECT TIMESTAMPDIFF(MICROSECOND, started, SYSDATE(6));
END//
DELIMITER ;
`;

function createBaseline(schema) {
  sql(`CREATE DATABASE ${schema}; USE ${schema}; ${migrations.slice(0, 5).join('\n')}\n${seed}`);
  assert.equal(sql(`SELECT COUNT(*) FROM ${schema}.campaign;`), '100000');
}

function measureMigration(schema, round) {
  const result = sql(`USE ${schema}; SET @started = SYSDATE(6);
    ${migrations[5]}
    SELECT TIMESTAMPDIFF(MICROSECOND, @started, SYSDATE(6));`);
  const elapsedUs = Number(result);
  assert.ok(elapsedUs > 0);
  assert.equal(sql(`SELECT COUNT(DISTINCT index_name) FROM information_schema.statistics
    WHERE table_schema = '${schema}' AND table_name = 'campaign'
      AND index_name IN ('campaign_owner_visit_idx', 'campaign_owner_review_due_idx', 'campaign_owner_reapply_idx');`), '3');
  console.log(JSON.stringify({ type: 'migration', round, rows: 100000, elapsedUs }));
}

function measureWrite(schema, operation) {
  if (operation === 'update') {
    // Give every measured update the same prior, non-null values in both schemas.
    sql(`UPDATE ${schema}.campaign SET name='write-bench-before', status='SELECTED',
      visit_date='2025-01-01', review_due_date='2025-02-01', reapply_date='2025-03-01'
      WHERE owner_id=1 AND id BETWEEN 1 AND ${batchSize};`);
  }
  const elapsedUs = Number(sql(`USE ${schema}; CALL write_batch('${operation}', ${batchSize});`));
  assert.ok(elapsedUs > 0);
  const range = operation === 'insert' ? 'id > 100000' : `id BETWEEN 1 AND ${batchSize}`;
  const offset = operation === 'insert' ? 'CAST(registration_key AS UNSIGNED)' : 'id';
  assert.equal(sql(`SELECT COUNT(*) FROM ${schema}.campaign WHERE owner_id=1 AND ${range}
    AND status='APPLIED'
    AND visit_date=DATE_ADD('2027-01-01', INTERVAL MOD(${offset},31) DAY)
    AND review_due_date=DATE_ADD('2027-02-01', INTERVAL MOD(${offset},28) DAY)
    AND reapply_date=DATE_ADD('2027-03-01', INTERVAL MOD(${offset},31) DAY);`), String(batchSize));
  if (operation === 'insert') sql(`DELETE FROM ${schema}.campaign WHERE id > 100000;`);
  return elapsedUs;
}

docker(['run', '-d', '--rm', '--name', container, '-e', 'MYSQL_ROOT_PASSWORD', image,
  '--innodb-buffer-pool-size=512M', '--innodb-flush-log-at-trx-commit=1', '--sync-binlog=1']);
try {
  let ready = false;
  for (let attempt = 0; attempt < 45; attempt++) {
    try {
      // The initialization daemon uses skip-networking and cannot pass this TCP check.
      docker(['exec', '-e', 'MYSQL_PWD', container, 'mysql', '--protocol=TCP', '-h127.0.0.1', '-uroot', '-e', 'SELECT 1']);
      ready = true;
      break;
    } catch {
      await wait(1000);
    }
  }
  assert.ok(ready, 'MySQL did not start');
  const [version, flushAtCommit, syncBinlog, binaryLog, bufferPoolBytes] = sql(
    'SELECT VERSION(), @@innodb_flush_log_at_trx_commit, @@sync_binlog, @@log_bin, @@innodb_buffer_pool_size;').split('\t');
  console.log(JSON.stringify({ type: 'conditions', version, batchSize, samplePairs, warmupPairs,
    flushAtCommit, syncBinlog, binaryLog, bufferPoolBytes }));
  createBaseline('v5');
  createBaseline('v6');
  measureMigration('v6', 1);
  for (const schema of ['v5', 'v6']) sql(`USE ${schema};\n${procedures}`);
  for (const operation of ['insert', 'update']) {
    for (let pair = 1 - warmupPairs; pair <= samplePairs; pair++) {
      const order = pair % 2 === 0 ? ['v6', 'v5'] : ['v5', 'v6'];
      for (const schema of order) {
        const elapsedUs = measureWrite(schema, operation);
        console.log(JSON.stringify({ type: 'write', operation, pair, schema, elapsedUs, verifiedRows: batchSize }));
      }
    }
  }
  for (let round = 2; round <= migrationsToMeasure; round++) {
    createBaseline('migration_sample');
    measureMigration('migration_sample', round);
    sql('DROP DATABASE migration_sample;');
  }
} finally {
  docker(['stop', container]);
}
