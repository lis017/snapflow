import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const directory = process.argv[2] ?? "docs/measurements/logs";
async function read(name) {
  return (await readFile(`${directory}/${name}.jsonl`, "utf8")).trim().split(/\r?\n/).map(JSON.parse);
}
const rank = (values, quantile) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * quantile) - 1];
for (const round of [1, 2, 3]) {
  const rows = await read(`operations-search-${round}`);
  const stats = {};
  for (const engine of ["mysql-fulltext", "elasticsearch"]) {
    const stream = rows.filter((row) => row.engine === engine);
    const samples = stream.filter((row) => row.micros !== undefined);
    assert.equal(stream[0].rows, 50_000);
    assert.equal(samples.length, 150);
    assert.ok(samples.every(({ matches }) => matches === 50));
    const values = samples.map(({ micros }) => micros);
    stats[engine] = { p50Micros: rank(values, 0.50), p95Micros: rank(values, 0.95), loadMs: stream[0].loadMs };
  }
  console.log(JSON.stringify({ round, ...stats }));
}

const [isolation] = await read("operations-isolation");
assert.equal(isolation.healthyWrites, 24);
assert.equal(isolation.writesWhileSearchStopped, 24);
assert.equal(isolation.outcomesPublishedWhileSearchStopped, 24);
assert.equal(isolation.offsetWhileBlocked, 1);
assert.equal(isolation.recordsConsumed - isolation.uniqueDocuments, 1);
console.log(JSON.stringify(isolation));

const changes = await read("traffic-release");
for (const row of changes) {
  assert.equal(row.count, row.samples.length);
  assert.equal(row.bad, row.samples.filter(({ ok }) => !ok).length);
}
const deployment = Object.fromEntries(["baseline", "candidate-rejected", "valid-promotion", "runtime-rollback"]
  .map((mode) => {
    const trials = changes.filter((row) => row.mode === mode);
    assert.equal(trials.length, 3);
    const samples = trials.reduce((sum, row) => sum + row.count, 0);
    const bad = trials.reduce((sum, row) => sum + row.bad, 0);
    if (mode === "candidate-rejected" || mode === "valid-promotion") assert.equal(bad, 0);
    if (mode === "runtime-rollback") assert.ok(trials.every((row) => row.samples.at(-1).ok &&
      row.samples.at(-1).release === "blue" && row.cachedCandidateBundle));
    return [mode, { samples, bad, rollbackMs: trials.map((row) => row.rollbackMs).filter(Number.isFinite) }];
  }));
console.log(JSON.stringify(deployment));
