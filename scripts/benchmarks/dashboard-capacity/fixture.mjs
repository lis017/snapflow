import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const url = 'http://127.0.0.1:28474';
const from = Date.parse('2027-01-01T00:00:00+09:00') / 1000;
const until = Date.parse('2027-02-01T00:00:00+09:00') / 1000;

function sql(statement) {
  const result = spawnSync('docker', ['exec', '-i', 'sf-capacity-db-399185', 'sh', '-ec',
    'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql -N -B -u "$MYSQL_USER" "$MYSQL_DATABASE"'],
  { input: statement, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function auth(i, register) {
  const email = 'capacity-' + i + '@example.test';
  const password = 'isolated-capacity-fixture';
  const csrf = await fetch(url + '/api/auth/csrf');
  assert.equal(csrf.status, 200);
  const token = await csrf.json();
  const headers = { Cookie: csrf.headers.getSetCookie()[0].split(';')[0], [token.headerName]: token.token };
  if (register) {
    const response = await fetch(url + '/api/auth/register', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(response.status, 201);
  }
  const login = await fetch(url + '/api/auth/login', {
    method: 'POST', headers, body: new URLSearchParams({ email, password }),
  });
  assert.equal(login.status, 204);
  return { Cookie: login.headers.getSetCookie().find(cookie => cookie.startsWith('JSESSIONID=')).split(';')[0] };
}

const which = process.argv[2];
assert.ok(['seed', 'smoke', 'invisible', 'visible', 'plan'].includes(which), 'Unknown fixture action');
if (which === 'seed') {
  for (let i = 1; i <= 4; i++) await auth(i, true);
  sql(`INSERT INTO campaign(owner_id,name,status,registered_at)
    WITH digit AS (SELECT 0 n UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9),
    ids AS (SELECT a.n+10*b.n+100*c.n+1000*d.n+10000*e.n+100000*f.n n FROM digit a,digit b,digit c,digit d,digit e,digit f WHERE f.n<=1)
    SELECT u.id, CONCAT('fixture-',SUBSTRING(u.email,10,1),'-',n), ELT(n%4+1,'APPLIED','SELECTED','VISITED','REVIEW_COMPLETED'),
    CASE n%6 WHEN 0 THEN NULL WHEN 1 THEN ${until} ELSE ${from}+n END
    FROM app_user u CROSS JOIN ids WHERE n<150000 ORDER BY u.id,n;
    ANALYZE TABLE app_user,campaign;`);
  assert.equal(sql('SELECT COUNT(*) FROM campaign'), '600000');
}

if (which === 'smoke' || which === 'seed') {
  const headers = await auth(1, false);
  const other = await auth(2, false);
  const path = '/api/campaigns/page?limit=50';
  const stats = '/api/campaigns/statistics?month=2027-01';
  assert.equal((await fetch(url + path)).status, 401);
  const page = await (await fetch(url + path, { headers })).json();
  assert.equal(page.items.length, 50);
  assert.equal(page.nextBefore, page.items.at(-1).id);
  assert.deepEqual(page.items.map(row => row.name), Array.from({ length: 50 }, (_, i) => 'fixture-1-' + (149999 - i)));
  const second = await (await fetch(url + path + '&before=' + page.nextBefore, { headers })).json();
  assert.equal(second.items[0].name, 'fixture-1-149949');
  assert.equal((await fetch(url + '/api/campaigns/' + page.items[0].id, { headers: other })).status, 404);
  const totals = await (await fetch(url + stats, { headers })).json();
  assert.deepEqual(totals, {
    month: '2027-01', monthlyRegistered: 100000, unknownRegistration: 25000,
    statusCounts: { APPLIED: 37500, SELECTED: 37500, VISITED: 37500, REVIEW_COMPLETED: 37500 },
  });
  console.log('Smoke passed: schema, pagination, authentication, owner isolation and month totals.');
}
if (which === 'invisible' || which === 'visible') {
  const exists = sql("SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='campaign' AND index_name='campaign_owner_status_registered_idx'");
  if (exists !== '0') sql('ALTER TABLE campaign ALTER INDEX campaign_owner_status_registered_idx ' + which.toUpperCase());
}
if (which === 'plan') {
  console.log(sql(`EXPLAIN ANALYZE SELECT status,COUNT(*),COUNT(CASE WHEN registered_at>=${from} AND registered_at<${until} THEN 1 END),COUNT(CASE WHEN registered_at IS NULL THEN 1 END) FROM campaign WHERE owner_id=1 GROUP BY status;`));
}
