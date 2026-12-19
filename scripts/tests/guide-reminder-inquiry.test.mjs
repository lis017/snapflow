import assert from "node:assert/strict";
import test from "node:test";
import { guideInquiry } from "../guide-reminder-inquiry.mjs";

const unresolved = {
  verdict: "UNCONFIRMED",
  finding: "DUE_UNKNOWN",
  evidence: { email: "synthetic-private@example.test", calendarDate: "2027-01-10" },
  nextChecks: ["SCHEDULER_HEALTH", "PROVIDER_LOG"],
};

test("모델에는 후보 코드만 보내고 미확정 상태를 유지한다", async () => {
  const response = await guideInquiry(unresolved, (facts) => {
    assert.deepEqual(facts, {
      verdict: "UNCONFIRMED", finding: "DUE_UNKNOWN",
      candidates: [{ code: "SCHEDULER_HEALTH" }, { code: "PROVIDER_LOG" }],
    });
    return { check: "PROVIDER_LOG", verdict: "CONFIRMED" };
  });
  assert.equal(response.verdict, "UNCONFIRMED");
  assert.equal(response.code, "PROVIDER_LOG");
  assert.equal(response.source, "model");
});

test("도구나 원인 확정을 제안하는 출력 및 모델 실패는 기본 후보로 돌아간다", async () => {
  const invalid = await guideInquiry(unresolved, () => ({ check: "SEND_NOW" }));
  const failed = await guideInquiry(unresolved, () => { throw new Error("unavailable"); });
  assert.deepEqual(invalid, failed);
  assert.equal(failed.code, "SCHEDULER_HEALTH");
  assert.equal(failed.source, "fallback");
});

test("Known Error는 모델을 호출하지 않는다", async () => {
  let called = false;
  const result = await guideInquiry({ verdict: "OBSERVED", finding: "PROVIDER_REJECTED" }, () => { called = true; });
  assert.equal(called, false);
  assert.equal(result.source, "rules");
});
