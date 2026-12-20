import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { connectSearch } from '../../ops-opensearch/client.mjs';

const [mode = 'paired'] = process.argv.slice(2);
assert.ok(['baseline', 'paired', 'smoke'].includes(mode));
const candidate = mode === 'baseline' ? null : await import('../../ops-opensearch/trace-timeline.mjs');
const image = 'opensearchproject/opensearch:2.19.4';
const name = 'snapflow-trace-' + randomUUID();
const index = 'snapflow-reminder-trace-v1-bench';
const start = '2026-12-01T00:00:00.000Z';
const end = '2026-12-01T00:00:04.000Z';
const eventsPerTrace = 8;
const traces = mode === 'smoke' ? 100 : 16_000;
const sampleSize = mode === 'smoke' ? 10 : 40;
const rounds = mode === 'smoke' ? 2 : 6;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60_000 }).trim();
const traceId = value => value.toString(16).padStart(32, '0');
const initialMapping = {
  settings: { number_of_shards: 8, number_of_replicas: 0, refresh_interval: '-1' },
  mappings: {
    dynamic: 'strict', _routing: { required: true },
    properties: {
      trace_id: { type: 'keyword' }, event_key: { type: 'keyword' }, service_name: { type: 'keyword' },
      event: { type: 'keyword' }, '@timestamp': { type: 'date' },
    },
  },
};

function event(n, j) {
  return {
    trace_id: traceId(n),
    event_key: traceId(n) + '-' + j,
    service_name: j < 4 ? 'relay' : 'worker',
    event: ['queued', 'published', 'publish_retry', 'published', 'received', 'consumed', 'receive_retry', 'consumed'][j],
    '@timestamp': new Date(Date.parse(start) + Math.floor(j / 2) * 1000).toISOString(),
  };
}

async function baseline(search, id, from = start, to = end, limit = 200, target = index) {
  const result = await search('POST', '/' + target + '/_search?allow_partial_search_results=false&request_cache=false', {
    size: limit + 1, track_total_hits: false,
    sort: [{ '@timestamp': 'asc' }, { event_key: 'asc' }],
    query: { bool: { filter: [{ term: { trace_id: id } }, { range: { '@timestamp': { gte: from, lt: to } } }] } },
  });
  return { events: result.hits.hits.map(hit => hit._source), shards: result._shards.total, tookMs: result.took };
}

async function seed(base) {
  const url = new URL('/_bulk', base);
  for (let n = 1; n <= traces; n += 250) {
    const lines = [];
    for (let id = n; id < Math.min(n + 250, traces + 1); id++) {
      const events = Array.from({ length: eventsPerTrace }, (_, j) => event(id, j));
      if (candidate) lines.push(candidate.timelineBulk(index, events).trimEnd());
      else for (const row of events) {
        lines.push(JSON.stringify({ index: { _index: index, _id: row.event_key, routing: row.trace_id } }), JSON.stringify(row));
      }
    }
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/x-ndjson' },
      body: lines.join('\n') + '\n', signal: AbortSignal.timeout(45_000),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.errors, false, JSON.stringify(result.items.find(x => x.index.error)?.index.error));
  }
}

async function run(search, base) {
  const ids = Array.from({ length: sampleSize }, (_, j) => 1 + Math.floor(j * traces / sampleSize));
  const queries = { baseline: n => baseline(search, traceId(n)) };
  if (candidate) queries.routed = n => candidate.traceTimeline(search, index, traceId(n), { from: start, to: end });
  for (const query of Object.values(queries)) for (const id of ids) await query(id);
  for (let r = 0; r < rounds; r++) {
    const order = Object.keys(queries);
    if (r % 2) order.reverse();
    for (const kind of order) {
      for (const id of ids) {
        const t0 = performance.now();
        const data = await queries[kind](id);
        const ms = performance.now() - t0;
        assert.deepEqual(data.events, Array.from({length: eventsPerTrace}, (_, j) => event(id, j)));
        assert.equal(data.shards, kind === 'baseline' ? 8 : 1);
        console.log(JSON.stringify({ kind, round: r + 1, trace: id, ms: +ms.toFixed(3), tookMs: data.tookMs, shards: data.shards, events: data.events.length }));
      }
    }
  }
  if (!candidate) return;
  const lookup = (id, from = start, to = end, limit = 200, target = index) =>
    candidate.traceTimeline(search, target, id, { from, to, limit });
  assert.deepEqual((await lookup(traceId(1), '2026-12-01T00:00:01.000Z', '2026-12-01T00:00:02.000Z')).events,
    [event(1, 2), event(1, 3)]);
  assert.deepEqual((await lookup(traceId(traces + 1))).events, []);
  await assert.rejects(lookup(traceId(1), start, end, 7), /exceeds/);
  await assert.rejects(lookup(traceId(1), start, end, 200, index + '-missing'), {status: 404});
  await assert.rejects(search('PUT', '/' + index + '/_doc/without-routing', event(1, 0)), {status: 400});
  for (const failure of [
    { timed_out: true, _shards: { total: 1, successful: 1, failed: 0 } },
    { timed_out: false, _shards: { total: 1, successful: 0, failed: 1 } },
    { timed_out: false, _shards: { total: 0, successful: 0, failed: 0 } },
  ]) {
    await assert.rejects(candidate.traceTimeline(async () => ({ ...failure, hits: { hits: [] } }),
      index, traceId(1), { from: start, to: end }), /incomplete/);
  }
  const cli = execFileSync(process.execPath, [
    new URL('../../ops-opensearch/trace-timeline.mjs', import.meta.url), index, traceId(1), start, end,
  ].map(value => value instanceof URL ? fileURLToPath(value) : value), {
    env: { ...process.env, OPENSEARCH_URL: base }, encoding: 'utf8', timeout: 15_000,
  });
  assert.deepEqual(JSON.parse(cli).events, Array.from({length: eventsPerTrace}, (_, j) => event(1, j)));
  console.log(JSON.stringify({ kind:'acceptance', passed:9, total:9 }));
}

let owned = false;
try {
  docker('run', '--rm', '-d', '--name', name, '-p', '127.0.0.1::9200',
    '--cpus=2', '--memory=1400m', '-e', 'discovery.type=single-node',
    '-e', 'DISABLE_SECURITY_PLUGIN=true', '-e', 'DISABLE_INSTALL_DEMO_CONFIG=true',
    '-e', 'OPENSEARCH_JAVA_OPTS=-Xms512m -Xmx512m', image);
  owned = true;
  const base = 'http://127.0.0.1:' + docker('port', name, '9200/tcp').split(':').at(-1);
  const search = connectSearch(base);
  for (let i = 0; ; i++) {
    try { await search('GET', '/_cluster/health?wait_for_status=yellow&timeout=2s'); break; }
    catch (error) { if (i === 79) throw error; await delay(1000); }
  }
  await search('PUT', '/' + index, candidate ? candidate.timelineMapping(8, { replicas: 0, refreshInterval: '-1' }) : initialMapping);
  await seed(base);
  await search('POST', '/' + index + '/_refresh');
  assert.equal((await search('GET', '/' + index + '/_count')).count, traces * eventsPerTrace);
  console.log(JSON.stringify({kind:'run', mode, documents:traces * eventsPerTrace, rounds, sampleSize, image, cpus:2, memoryMiB:1400, heapMiB:512}));
  const counts = await search('GET', '/_cat/shards/' + index + '?format=json&h=shard,docs');
  const shardDocuments = counts.sort((a, b) => Number(a.shard) - Number(b.shard)).map(x => Number(x.docs));
  assert.equal(shardDocuments.reduce((sum, n) => sum + n, 0), traces * eventsPerTrace);
  console.log(JSON.stringify({kind:'distribution', shardDocuments}));
  await run(search, base);
} finally {
  if (owned) docker('stop', name);
}
