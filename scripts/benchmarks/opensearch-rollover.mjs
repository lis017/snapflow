import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { connectSearch, filteredAlias, readDocuments } from '../../ops-opensearch/client.mjs';

const [mode, ...extra] = process.argv.slice(2);
assert.ok(['blind', 'guarded'].includes(mode) && !extra.length);
const guarded = mode === 'guarded' ? await import('../../ops-opensearch/rollover.mjs') : undefined;
const image = 'opensearchproject/opensearch:2.19.4';
const docker = (...args) => execFileSync('docker', args, { encoding:'utf8', timeout:30000 }).trim();

function prepareImage() {
  try {
    execFileSync('docker', ['image', 'inspect', image], { timeout:30_000, stdio:'ignore' });
  } catch (error) {
    if (error.status !== 1) throw error;
    execFileSync('docker', ['pull', image], { timeout:180_000, stdio:'inherit' });
  }
}

const name = 'snapflow-os-' + randomUUID();
let owned = false;

function event(id, revision, status, title, deleted = false) {
  return { id: String(id).padStart(3, '0'), revision, status, title, deleted };
}

function fixture() {
  const initial = Array.from({ length:48 }, (_, i) => event(i + 1, 1, 'pending', 'baseline ' + (i + 1)));
  const changed = [
    ...Array.from({ length:18 }, (_, i) => event(i + 1, 2, 'ready', 'updated alert ' + (i + 1))),
    ...Array.from({ length:8 }, (_, i) => event(i + 19, 2, 'closed', 'removed ' + (i + 19), true)),
    ...Array.from({ length:4 }, (_, i) => event(i + 49, 2, 'ready', 'new alert ' + (i + 49))),
  ];
  return { initial, changed, manifest: [...new Map([...initial, ...changed].map(row => [row.id, row])).values()] };
}

function mapping(titleKind) {
  return {
    settings: { number_of_shards:1, number_of_replicas:0, refresh_interval:'-1' },
    mappings: { dynamic:'strict', properties: {
      revision:{ type:'long' }, status:{ type:'keyword' }, title:{ type:titleKind }, deleted:{ type:'boolean' },
    } },
  };
}

async function putBlind(search, index, row) {
  const { id, ...doc } = row;
  await search('PUT', '/' + index + '/_doc/' + id, doc);
}

async function refresh(search, ...indexes) {
  await search('POST', '/' + indexes.join(',') + '/_refresh');
}

function compare(rows, manifest) {
  const expected = manifest.filter(row => !row.deleted);
  const want = new Map(expected.map(row => [row.id, row]));
  const got = new Map(rows.map(row => [row.id, row]));
  const stale = expected.filter(row => got.has(row.id) && got.get(row.id).revision !== row.revision).length;
  const unexpected = rows.filter(row => !want.has(row.id)).length;
  const missing = expected.filter(row => !got.has(row.id)).length;
  return { stale, unexpected, missing, visible:rows.length, expectedVisible:expected.length };
}

async function trial(search, round) {
  const old = 'activity-old-' + round;
  const next = 'activity-next-' + round;
  const alias = 'activity-live-' + round;
  const { initial, changed, manifest } = fixture();

  await search('PUT', '/' + old, mapping('keyword'));
  await search('PUT', '/' + next, mapping('text'));
  await search('POST', '/_aliases', { actions:[filteredAlias(old,alias)] });
  const put = guarded ? guarded.applyVersion : putBlind;
  for (const row of initial) await put(search,old,row);
  await refresh(search, old);
  const snapshot = (await readDocuments(search, alias, 100)).map(({ version, ...row }) => row);
  assert.equal(snapshot.length, 48);

  const delayed = guarded ? changed.at(-1) : undefined;
  for (const row of changed) {
    await put(search,old,row);
    if (row !== delayed) await put(search,next,row);
  }
  if (guarded) {
    const replay = await put(search,next,changed[0]);
    assert.equal(replay,'duplicate');
    await assert.rejects(put(search,next,{ ...changed[0], status:'conflicting' }), /Conflicting contents/);
    const reordered = [];
    for (const row of snapshot) reordered.push(await put(search,next,row));
    assert.equal(reordered.filter(result => result === 'stale').length,26);
    await assert.rejects(guarded.switchAlias(search,alias,old,next,manifest), /does not match the manifest/);
    assert.equal(await guarded.activeIndex(search,alias),old);
    await put(search,next,delayed);
    await guarded.switchAlias(search,alias,old,next,manifest);

    const metrics = compare(await readDocuments(search,alias,100), manifest);
    assert.deepEqual(metrics, { stale:0, unexpected:0, missing:0, visible:44, expectedVisible:44 });
    const newTitleSearch = await search('POST','/' + alias + '/_search', {
      query:{ match:{ title:{ query:'updated alert', operator:'and' } } }, size:0, track_total_hits:true,
    });
    assert.equal(newTitleSearch.hits.total.value,18);
    const later = event(1,3,'ready','later across rollback');
    await put(search,old,later);
    await put(search,next,later);
    const revised = manifest.map(row => row.id === later.id ? later : row);
    await guarded.switchAlias(search,alias,next,old,revised);
    const restored = await readDocuments(search,alias,100);
    assert.equal(await guarded.activeIndex(search,alias),old);
    assert.equal(restored.find(row => row.id === later.id).revision,3);
    assert.deepEqual(compare(restored,revised),metrics);
    console.log(JSON.stringify({ mode, round, ...metrics, cutoverWithMismatch:false,
      missingCandidateBlocked:true, staleBackfillsBlocked:26, duplicateReplays:1,
      conflictingReplaysBlocked:1, titleMatches:18, rollbackLatestRevision:3 }));
    return;
  }
  for (const row of snapshot) await putBlind(search,next,row);
  await refresh(search, old, next);
  await search('POST', '/_aliases', { actions:[
    { remove: { index: old, alias } }, filteredAlias(next,alias),
  ] });

  const visible = await readDocuments(search, alias, 100);
  const metrics = compare(visible, manifest);
  assert.deepEqual(metrics, { stale:18, unexpected:8, missing:0, visible:52, expectedVisible:44 });
  console.log(JSON.stringify({ mode, round, ...metrics, cutoverWithMismatch: true }));
}

prepareImage();

try {
  docker('run','--pull=never','--rm','-d','--name',name,'--cpus','2','--memory','1200m','--publish','127.0.0.1::9200',
    '-e','discovery.type=single-node','-e','DISABLE_SECURITY_PLUGIN=true','-e','DISABLE_INSTALL_DEMO_CONFIG=true',
    '-e','OPENSEARCH_JAVA_OPTS=-Xms512m -Xmx512m',image);
  owned = true;
  const port = docker('port',name,'9200/tcp').split(':').at(-1);
  const search = connectSearch('http://127.0.0.1:' + port);
  const limit = Date.now() + 90_000;
  while (true) {
    try { if ((await search('GET','/_cluster/health')).status === 'green') break; } catch { /* startup */ }
    if (Date.now() >= limit) throw new Error('OpenSearch startup timed out');
    await delay(700);
  }
  for (let round = 1; round <= 3; round++) await trial(search,round);
} finally {
  if (owned) docker('stop','--time','3',name);
}
