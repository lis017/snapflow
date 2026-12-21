import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [mode, image] = process.argv.slice(2);
assert.ok(['baseline', 'candidate'].includes(mode) && image,
  'Usage: node scripts/benchmarks/pilot-onboarding.mjs baseline|candidate APP_IMAGE');
const name = 'snapflow-pilot-test-' + randomUUID().slice(0, 8);
const db = name + '-db';
const app = name + '-app';
const frontend = fileURLToPath(new URL('../../frontend', import.meta.url));
const digest = createHash('sha256').update('F'.repeat(43)).digest('hex');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe', timeout: 240000 }).trim();
let owned = false;

try {
  docker('network', 'create', '--internal', name);
  owned = true;
  docker('run', '--rm', '-d', '--name', db, '--network', name, '-e', 'MYSQL_ROOT_PASSWORD=synthetic-root',
    '-e', 'MYSQL_DATABASE=scheduler', '-e', 'MYSQL_USER=fixture', '-e', 'MYSQL_PASSWORD=synthetic-db', 'mysql:8.4.13');
  for (let n = 0; ; n++) {
    try {
      docker('exec', db, 'sh', '-ec', 'MYSQL_PWD="$MYSQL_PASSWORD" mysql -h 127.0.0.1 -u "$MYSQL_USER" "$MYSQL_DATABASE" -e "SELECT 1"');
      break;
    } catch (error) {
      if (n === 59) throw error;
      await delay(1000);
    }
  }
  docker('run', '--rm', '-d', '--name', app, '--network', name,
    '-e', 'DB_URL=jdbc:mysql://' + db + ':3306/scheduler?allowPublicKeyRetrieval=true&sslMode=DISABLED',
    '-e', 'DB_USERNAME=fixture', '-e', 'DB_PASSWORD=synthetic-db',
    '-e', 'SESSION_COOKIE_SECURE=false', '-e', 'REMINDER_SCHEDULER_ENABLED=false',
    '-e', 'PILOT_CLAIM_ACCOUNT_ID=1', '-e', 'PILOT_CLAIM_EXPIRES_AT=2099-01-01T00:00:00Z',
    '-e', 'PILOT_CLAIM_SHA256=' + digest, image);
  console.log(docker('run', '--rm', '--network', name, '--ipc=host',
    '--mount', 'type=bind,source=' + frontend + ',target=/tests,readonly',
    '-e', 'PILOT_TEST_BASE=http://' + app + ':8080', 'mcr.microsoft.com/playwright:v1.66.0-noble',
    'node', '/tests/scripts/pilot-onboarding-acceptance.mjs', mode));
} catch (error) {
  if (owned) {
    try { console.error(docker('logs', '--tail', '20', app)); } catch {}
  }
  if (error.stderr) console.error(error.stderr);
  throw error;
} finally {
  if (owned) {
    for (const container of [app, db]) {
      try { docker('stop', container); } catch {}
    }
    docker('network', 'rm', name);
  }
}
