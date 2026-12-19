import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const [mode, ...extra] = process.argv.slice(2);
if (mode !== 'indexed' || extra.length) throw new Error('Usage: compare.mjs indexed');

const image = 'grafana/loki:3.5.8';
const traces = 120;
const stages = [
  ['relay', 'queued'],
  ['worker', 'consumed'],
  ['worker', 'provider_retry'],
  ['worker', 'accepted'],
];
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30000 }).trim();

function fixture(trial, start) {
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
    const stream = { exercise: trial, service_name: service, trace_id: trace };
    const key = JSON.stringify(stream);
    if (!streams.has(key)) streams.set(key, { stream, values: [] });
    streams.get(key).values.push([timestamp, JSON.stringify({ event })]);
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
      if (ready?.ok) return await work(base);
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
  const rows = fixture(trial, start);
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
    const answer = await query(`{exercise="${trial}",trace_id="${expected[0].trace}"}`);
    const elapsed = performance.now() - startTime;
    const history = answer.result.flatMap(({ stream, values }) => values.map(([at, line]) =>
      ({ at: BigInt(at), service: stream.service_name, event: JSON.parse(line).event })))
      .sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0)
      .map(({ service, event }) => [service, event]);
    reconstruction.push({ correct: JSON.stringify(history) === JSON.stringify(expected.map(x => [x.service, x.event])), elapsed });
  }
  const correct = reconstruction.filter(x => x.correct);
  const p95 = correct.length ? correct.map(x => x.elapsed).sort((a, b) => a - b)[Math.ceil(correct.length * 0.95) - 1] : null;
  if (quota) {
    assert.equal(pushStatus, 429);
    assert.ok(complete.length < rows.length);
  } else {
    assert.equal(complete.length, rows.length);
    assert.equal(correct.length, reconstruction.length);
    assert.equal(series.length, traces * 2);
  }
  console.log(JSON.stringify({ mode, round, quota, pushStatus, expectedLogs: rows.length, acceptedLogs: complete.length,
    indexedStreams: series.length, exactTraces: correct.length, sampledTraces: reconstruction.length,
    traceP95Ms: p95 === null ? null : Number(p95.toFixed(2)), bodyBytes: Buffer.byteLength(encoded) }));
}

await withLoki(5000, async base => {
  for (let round = 1; round <= 3; round++) await trial(base, round, false);
});
await withLoki(100, base => trial(base, 1, true));
