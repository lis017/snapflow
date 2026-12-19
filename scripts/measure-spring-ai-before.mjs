import { readFile } from "node:fs/promises";
import { guideInquiry } from "./guide-reminder-inquiry.mjs";

const cases = JSON.parse(await readFile(new URL("../ops-ai/src/test/resources/spring-ai-cases.json", import.meta.url)));
const candidates = {
  FAILURE_UNKNOWN: ["PROVIDER_LOG", "SCHEDULER_HEALTH"],
  DUE_UNKNOWN: ["SCHEDULER_HEALTH", "PROVIDER_LOG"],
  RESERVATION_UNKNOWN: ["SCHEDULE_CHANGE", "SCHEDULER_HEALTH"],
};
for (const row of cases) {
  const nextChecks = candidates[row.finding];
  let modelCalls = 0;
  const result = await guideInquiry({ verdict: nextChecks ? "UNCONFIRMED" : "OBSERVED", finding: row.finding, nextChecks },
    () => {
      modelCalls++;
      if (["bad-json", "model-down"].includes(row.id)) throw new Error("synthetic provider failure");
      return { check: row.check, status: row.status };
    });
  console.log(JSON.stringify({ id: row.id, mode: "existing", expected: row.allow,
    accepted: result.source === "model", verdict: result.verdict, modelCalls, toolCalls: 0 }));
}
