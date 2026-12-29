import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { deviceDraft } from '../src/device-dates.ts';

const cases = JSON.parse(await readFile(new URL('./fixtures/device-dates-holdout.json', import.meta.url), 'utf8'));
const metrics = Object.fromEntries(['visitDate', 'reviewDueDate', 'reapplyDate'].map((role) =>
  [role, { expected: 0, correct: 0, missing: 0, wrong: 0 }]));
const failures = [];
const expectedMisses = [];
let boundaryCases = 0;
for (const [id, source, expected, expectedMiss] of cases) {
  if (expectedMiss) expectedMisses.push([id, expectedMiss, 'missing']);
  const result = deviceDraft(source);
  if (Object.keys(expected).length === 0) boundaryCases++;
  for (const [role, summary] of Object.entries(metrics)) {
    const target = expected[role] ?? null;
    const proposed = result?.[role].value ?? null;
    if (target !== null) summary.expected++;
    if (proposed === null && target === null) continue;
    if (proposed === target) {
      summary.correct++;
      assert.ok(source.includes(result[role].evidence));
    } else if (proposed === null) {
      summary.missing++;
      failures.push([id, role, 'missing']);
    } else {
      summary.wrong++;
      failures.push([id, role, 'wrong']);
    }
  }
  if (result) {
    assert.equal(result.name.value, null);
    assert.equal(result.status.value, null);
  }
}
for (const summary of Object.values(metrics)) {
  summary.coverage = summary.expected ? 1 - summary.missing / summary.expected : 0;
}
console.log(JSON.stringify({ cases: cases.length, boundaryCases, metrics, failures }, null, 2));
assert.deepEqual(failures, expectedMisses);
