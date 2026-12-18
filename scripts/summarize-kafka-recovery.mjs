import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const file = process.argv[2] ?? "docs/measurements/logs/kafka-partition-recovery.jsonl";
const rows = (await readFile(file, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
const trials = rows.filter(({ type }) => type === "summary");
assert.ok(trials.length, "No completed trial");
assert.equal(new Set(trials.map(({ trial }) => trial)).size, trials.length, "Duplicate trial");

for (const result of trials) {
  const samples = rows.filter((row) => row.trial === result.trial && row.type === "sample");
  assert.ok(samples.length, "Missing lag samples");
  assert.equal(result.events, result.uniqueApplied);
  assert.equal(result.orderViolations, 0);
  assert.ok(result.duplicatesSuppressed > 0);
  assert.equal(result.published.reduce((sum, count) => sum + count, 0), result.events);
  assert.deepEqual(result.peakLag, result.peakLag.map((_, i) => Math.max(...samples.map(({ lag }) => lag[i]))));
  assert.ok(samples.at(-1).lag.every((lag) => lag === 0));
  const data = rows.find((row) => row.trial === result.trial && row.type === "latency")?.histogram;
  assert.ok(data?.length, "Missing latency histogram");
  assert.equal(data.reduce((sum, [, count]) => sum + count, 0), result.events);
  let count = 0;
  const p95 = data.find(([, frequency]) => (count += frequency) >= Math.ceil(result.events * 0.95))[0];
  assert.equal(result.p95Ms, p95);
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
};
const metrics = ["maxLag", "p95Ms", "recoveryMs", "reassignMs", "duplicatesSuppressed", "sendMs"];
for (const mode of new Set(trials.map((trial) => trial.mode))) {
  const results = trials.filter((trial) => trial.mode === mode)
    .map((trial) => ({ ...trial, maxLag: Math.max(...trial.peakLag) }));
  console.log(JSON.stringify({
    mode,
    trials: results.length,
    median: Object.fromEntries(metrics.map((metric) => [metric, median(results.map((row) => row[metric]))])),
    rows: results.map(({ trial, published, peakLag, p95Ms, recoveryMs, reassignMs, duplicatesSuppressed, sendMs }) =>
      ({ trial, published, peakLag, p95Ms, recoveryMs, reassignMs, duplicatesSuppressed, sendMs })),
  }));
}
