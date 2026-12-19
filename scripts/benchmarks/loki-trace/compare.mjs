import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const [mode, ...extra] = process.argv.slice(2);
if (!['indexed', 'metadata', 'collector'].includes(mode) || extra.length) {
  throw new Error('Usage: compare.mjs indexed|metadata|collector');
}

const image = 'grafana/loki:3.5.8';
const traces = 120;
const stages = [
  ['relay', 'queued'],
  ['worker', 'consumed'],
  ['worker', 'provider_retry'],
  ['worker', 'accepted'],
];
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30000 }).trim();

function fixture(start) {
  return Array.from({ length: traces }, (_, sequence) => {
    const trace = (sequence + 1).toString(16).padStart(32, '0');
    return stages.map(([service, event], position) => ({
      trace, service, event: sequence % 2 === 0 && position === 3 ? 'retry_exhausted' : event,
      timestamp: (start + BigInt(sequence * 10 + position)).toString(),
    }));
  }).flat();
}

function payload(trial, rows) {
  const streams = new Map();
  for (const { trace, service, event, timestamp } of rows) {
    const stream = { exercise: trial, service_name: service };
    if (mode === 'indexed') stream.trace_id = trace;
    const key = JSON.stringify(stream);
    if (!streams.has(key)) streams.set(key, { stream, values: [] });
    const line = [timestamp, JSON.stringify({ event })];
    if (mode === 'metadata') line.push({ trace_id: trace });
    streams.get(key).values.push(line);
  }
  return { streams: [...streams.values()] };
}

async function withLoki(limit, work) {
  const name = `snapflow-loki-${randomUUID()}`;
  let owned = false;
  try {
    docker('run', '--detach', '--rm', '--name', name, '--cpus', '1', '--memory', '512m',
      '--publish', '127.0.0.1::3100', image, '-config.file=/etc/loki/local-config.yaml',
      '-log.level=warn', `-ingester.max-global-streams-per-user=${limit}`);
    owned = true;
    const port = docker('port', name, '3100/tcp').split(':').at(-1);
    const base = `http://127.0.0.1:${port}`;
    for (let tries = 0; tries < 80; tries++) {
      const ready = await fetch(`${base}/ready`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (ready?.ok) return await work(base, name);
      await delay(400);
    }
    throw new Error('Loki readiness timed out');
  } finally {
    if (owned) docker('stop', '--time', '2', name);
  }
}

async function get(base, path, params) {
  const response = await fetch(`${base}/loki/api/v1/${path}?${new URLSearchParams(params)}`,
    { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Loki ${path}: ${response.status} ${await response.text()}`);
  return (await response.json()).data;
}

async function trial(base, round, quota) {
  const trial = `trial${round}`;
  const start = BigInt(Date.now() - 1000) * 1000000n;
  const range = { start: start.toString(), end: (start + 1000000n).toString() };
  const rows = fixture(start);
  const encoded = JSON.stringify(payload(trial, rows));
  const request = await fetch(`${base}/loki/api/v1/push`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: encoded, signal: AbortSignal.timeout(5000),
  });
  const pushStatus = request.status;
  const diagnostic = await request.text();
  assert.ok(pushStatus === 204 || (quota && pushStatus === 429), diagnostic);
  const selector = `{exercise="${trial}"}`;
  const series = await get(base, 'series', { ...range, 'match[]': selector });
  const query = (filter) => get(base, 'query_range', { ...range, query: filter, direction: 'forward', limit: '1000' });
  const complete = (await query(selector)).result.flatMap(x => x.values);
  const reconstruction = [];
  for (let sequence = 0; sequence < traces; sequence += 10) {
    const expected = rows.slice(sequence * 4, sequence * 4 + 4);
    const startTime = performance.now();
    const id = expected[0].trace;
    const filter = mode === 'indexed' ? `{exercise="${trial}",trace_id="${id}"}` : `${selector} | trace_id="${id}"`;
    const answer = await query(filter);
    const elapsed = performance.now() - startTime;
    const history = answer.result.flatMap(({ stream, values }) => values.map(([at, line]) =>
      ({ at: BigInt(at), service: stream.service_name, event: JSON.parse(line).event })))
      .sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0)
      .map(({ service, event }) => [service, event]);
    reconstruction.push({ correct: JSON.stringify(history) === JSON.stringify(expected.map(x => [x.service, x.event])), elapsed });
  }
  const correct = reconstruction.filter(x => x.correct);
  const p95 = correct.length ? correct.map(x => x.elapsed).sort((a, b) => a - b)[Math.ceil(correct.length * 0.95) - 1] : null;
  if (quota && mode === 'indexed') {
    assert.equal(pushStatus, 429);
    assert.ok(complete.length < rows.length);
  } else {
    assert.equal(complete.length, rows.length);
    assert.equal(correct.length, reconstruction.length);
    assert.equal(series.length, mode === 'indexed' ? traces * 2 : 2);
    if (mode === 'metadata') assert.ok(series.every(stream => !('trace_id' in stream)));
  }
  console.log(JSON.stringify({ mode, round, quota, pushStatus, expectedLogs: rows.length, acceptedLogs: complete.length,
    indexedStreams: series.length, exactTraces: correct.length, sampledTraces: reconstruction.length,
    traceP95Ms: p95 === null ? null : Number(p95.toFixed(2)), bodyBytes: Buffer.byteLength(encoded) }));
}

async function verifyCollector(base, loki) {
  const fixtureFile = fileURLToPath(new URL('./reminder-fixture.txt', import.meta.url));
  const config = fileURLToPath(new URL('../../../deploy/operations/loki/reminders.alloy', import.meta.url));
  const name = `snapflow-alloy-${randomUUID()}`;
  const start = (BigInt(Date.now() - 1000) * 1000000n).toString();
  let owned = false;
  try {
    docker('run', '--detach', '--rm', '--name', name, '--network', `container:${loki}`,
      '--mount', `type=bind,source=${fixtureFile},target=/fixture.txt,readonly`,
      '--mount', `type=bind,source=${config},target=/reminders.alloy,readonly`,
      '-e', 'SNAPFLOW_LOG_PATH=/fixture.txt',
      '-e', 'SNAPFLOW_LOKI_PUSH_URL=http://127.0.0.1:3100/loki/api/v1/push',
      'grafana/alloy:v1.8.3', 'run', '--storage.path=/tmp/alloy', '/reminders.alloy');
    owned = true;
    const selector = '{job="snapflow-reminder"}';
    const query = `${selector} | trace_id="00000000000000000000000000000011"`;
    const range = () => ({ start, end: (BigInt(Date.now() + 1000) * 1000000n).toString() });
    const logs = async query => (await get(base, 'query_range', { ...range(), query, direction: 'forward' }))
      .result.flatMap(({ values }) => values.map(([, line]) => line)).sort();
    let traced = [];
    for (let attempts = 0; attempts < 30 && traced.length < 3; attempts++) {
      await delay(500);
      traced = await logs(query);
    }
    assert.deepEqual(traced, ['queued', 'receive_retry', 'received'].sort());
    assert.deepEqual(await logs(selector), traced);
    const series = await get(base, 'series', { ...range(), 'match[]': selector });
    assert.equal(series.length, 2);
    assert.ok(series.every(stream => !('trace_id' in stream) && !('filename' in stream)));
    console.log(JSON.stringify({ mode, incomingLines: 6, keptLines: traced.length, indexedStreams: series.length,
      markerAndSuffixStripped: true, malformedAndForeignDropped: true }));
  } catch (failure) {
    if (owned) console.error(docker('logs', '--tail', '16', name));
    throw failure;
  } finally {
    if (owned) docker('stop', '--time', '2', name);
  }
}

if (mode === 'collector') await withLoki(100, verifyCollector);
else {
  await withLoki(5000, async base => {
    for (let round = 1; round <= 3; round++) await trial(base, round, false);
  });
  await withLoki(100, base => trial(base, 1, true));
}
