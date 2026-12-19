import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const file = process.argv[2] ?? "docs/measurements/logs/rabbit-retry-isolation.jsonl";
const rows = (await readFile(file, "utf8")).trim().split(/\r?\n/).map(JSON.parse);
const trials = rows.filter(({ mode }) => mode);
assert.equal(trials.length, 6);
assert.deepEqual(trials.map(({ mode }) => mode), ["inline", "delayed", "delayed", "inline", "inline", "delayed"]);
for (const trial of trials) {
  assert.equal(trial.normal, 48);
  assert.equal(trial.receipts, 49);
  assert.equal(trial.duplicateRows, 0);
}
const median = (values) => values.toSorted((a, b) => a - b)[1];
for (const mode of ["inline", "delayed"]) {
  const set = trials.filter((trial) => trial.mode === mode);
  const metrics = ["normalP95Micros", "recoveryMs", "quarantineMs"];
  console.log(JSON.stringify({ mode, trials: set.length,
    medians: Object.fromEntries(metrics.map((key) => [key, median(set.map((trial) => trial[key]))])),
    values: set,
  }));
}
const handoff = rows.find((row) => row.unresolvedRoute);
assert.deepEqual(handoff, { unresolvedRoute: 1, originalRedelivered: 1, uniqueReceipts: 1 });
console.log(JSON.stringify(handoff));
