import assert from "node:assert/strict";
import test from "node:test";
import { diagnose } from "../diagnose-reminders.mjs";

const metric = (name, value, labels = {}) => ({
  metric: { __name__: name, job: "snapflow", ...labels },
  value: [1_800_000_000, String(value)],
});
const reasons = ["ACCEPTED", "PROVIDER_RETRY", "PROVIDER_REJECTED", "RETRY_EXHAUSTED", "EXPIRED", "RECIPIENT_BLOCKED"];
const fixture = ({ up = 1, pending = 0, age = 0, counts = {} } = {}) => [
  metric("up", up), metric("snapflow_reminder_outbox_pending", pending),
  metric("snapflow_reminder_outbox_oldest_seconds", age),
  ...reasons.map((reason) => metric("snapflow_reminder_outcomes_last_hour", counts[reason] ?? 0, { reason })),
];

test("각 수용 사건에서 순차와 일괄 조회가 동일한 증거 및 판정을 반환한다", async () => {
  const cases = [
    [fixture({ counts: { PROVIDER_RETRY: 2 } }), "우선 확인", ["PROVIDER_RETRY"]],
    [fixture({ counts: { RECIPIENT_BLOCKED: 1 } }), "우선 확인", ["RECIPIENT_BLOCKED"]],
    [fixture({ pending: 3, age: 97 }), "우선 확인", ["RELAY_BACKLOG"]],
    [fixture({ counts: { PROVIDER_REJECTED: 3, EXPIRED: 1 } }), "미확정", ["PROVIDER_REJECTED", "EXPIRED"]],
    [fixture({ up: 0, counts: { PROVIDER_RETRY: 5 } }), "미확정", []],
    [fixture().slice(0, -1), "미확정", []],
    [fixture({ counts: { ACCEPTED: 2 } }), "미확정", []],
    [[...fixture(), metric("up", 1, { instance: "other" })], "미확정", []],
  ];
  let before = 0;
  let after = 0;
  for (const [rows, verdict, codes] of cases) {
    const query = async (promql) => rows.filter((row) => promql.includes(row.metric.__name__ + "{") || promql.includes("=~"));
    const { queries: a, ...sequential } = await diagnose(query, "sequential");
    const { queries: b, ...batched } = await diagnose(query);
    assert.deepEqual(sequential, batched);
    assert.equal(batched.verdict, verdict);
    assert.deepEqual(batched.candidates.map((item) => item.code), codes);
    before += a;
    after += b;
  }
  assert.equal(before, 32);
  assert.equal(after, 8);
  console.log(`AX synthetic_cases=${cases.length} sequential_queries=${before} batched_queries=${after} decisions_agree=8`);
});

test("모델은 관측된 후보에서만 선택하고 모델 실패 시 기본 후보로 돌아간다", async () => {
  const { proposeCheck } = await import("../reminder-incident-brief.mjs");
  const diagnosis = { verdict: "미확정", candidates: [{ code: "RELAY_BACKLOG", count: 1 }] };
  assert.equal((await proposeCheck(diagnosis, () => ({ check: "RELAY_BACKLOG" }))).source, "model");
  assert.equal((await proposeCheck(diagnosis, () => ({ check: "invented" }))).source, "fallback");
  assert.equal((await proposeCheck(diagnosis, () => { throw Error("unavailable"); })).checkCode, "RELAY_BACKLOG");
});
