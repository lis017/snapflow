import assert from 'node:assert/strict';
import test from 'node:test';
import { compare } from './release-check.mjs';

const fixtures = ['hard', 'ordinary'].map(id => ({ id, headers: ['Name'], rows: [['exact']] }));
function evaluator(failAt = [], liveCalls = []) {
  return async (fixture, prompt) => {
    const index = liveCalls.push({ fixture: fixture.id, prompt });
    const table = { headers: ['Name'], rows: [[failAt.includes(index) ? 'wrong' : 'exact']] };
    return {
      table, usage: { input_tokens: 15, output_tokens: 5, cached_input_tokens: 2 },
      elapsedMs: 100,
    };
  };
}

test('nominates removal only after every representative case matches in both arms', async () => {
  const calls = [];
  const result = await compare(fixtures, evaluator([], calls));
  assert.equal(result.decision, 'consider-removing-harness');
  assert.equal(result.calls, 6);
  assert.equal(result.totals.lean.tokens, 40);
  assert.equal(result.totals.guarded.tokens, 80);
  assert.deepEqual(calls.map(({ prompt }) => Number(prompt.includes('Draft JSON'))), [0, 0, 1, 0, 1, 0]);
  assert.ok(result.results.every(row => row.lean.calls.every(call => !('table' in call))));
});

test('blocks a quality failure and skips cases that cannot change the decision', async () => {
  const calls = [];
  const result = await compare(fixtures, evaluator([1], calls));
  assert.equal(result.decision, 'inspect-quality-failure');
  assert.equal(result.firstFailureCalls, 3);
  assert.equal(calls.length, 3);
});

test('full comparison reports the same failure decision and records unneeded calls', async () => {
  const result = await compare(fixtures, evaluator([3]), { full: true });
  assert.equal(result.decision, 'inspect-quality-failure');
  assert.equal(result.firstFailureCalls, 3);
  assert.equal(result.calls, 6);
});

test('retains the harness if cache-adjusted tokens increase despite fewer total tokens', async () => {
  let index = 0;
  const result = await compare(fixtures.slice(0, 1), async () => ({
    table: { headers: ['Name'], rows: [['exact']] },
    usage: { input_tokens: 20, output_tokens: 0, cached_input_tokens: index++ ? 18 : 0 },
    elapsedMs: 100,
  }));
  assert.equal(result.decision, 'retain-harness');
});
