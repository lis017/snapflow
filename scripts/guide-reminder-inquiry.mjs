import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { chooseWithCodex } from "./reminder-incident-brief.mjs";

const labels = Object.freeze({
  PROVIDER_LOG: "메일 공급자 발송 기록을 확인한다.",
  SCHEDULER_HEALTH: "예약 처리 상태를 확인한다.",
  SCHEDULE_CHANGE: "최근 일정과 설정 변경을 확인한다.",
});
const unresolved = new Set(["FAILURE_UNKNOWN", "DUE_UNKNOWN", "RESERVATION_UNKNOWN"]);
const instructions = [
  "Choose the first read-only check for an unconfirmed reminder inquiry. Do not use tools or infer a cause.",
  "FAILURE_UNKNOWN: prioritize the provider log. DUE_UNKNOWN: prioritize scheduler health.",
  "RESERVATION_UNKNOWN: prioritize schedule changes. Select only from the supplied codes.",
];

export async function guideInquiry(diagnosis, choose) {
  if (diagnosis.verdict !== "UNCONFIRMED" || !unresolved.has(diagnosis.finding)) {
    return { verdict: diagnosis.verdict, source: "rules" };
  }
  const candidates = [...new Set(Array.isArray(diagnosis.nextChecks) ? diagnosis.nextChecks : [])].filter((code) => Object.hasOwn(labels, code));
  let code = candidates[0];
  if (!code) return { verdict: "UNCONFIRMED", source: "fallback" };
  let source = "rules";
  if (choose) {
    source = "fallback";
    try {
      const choice = await choose({ verdict: "UNCONFIRMED", finding: diagnosis.finding, candidates: candidates.map((code) => ({ code })) },
        instructions);
      if (candidates.includes(choice?.check)) {
        code = choice.check;
        source = "model";
      }
    } catch {
      // Use the existing candidate when the optional model path fails.
    }
  }
  return { verdict: "UNCONFIRMED", source, code, nextCheck: labels[code] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, ...options] = process.argv.slice(2);
  if (!file) throw new Error("Usage: node scripts/guide-reminder-inquiry.mjs EVIDENCE.json [--ai]");
  console.log(JSON.stringify(await guideInquiry(JSON.parse(await readFile(file, "utf8")),
    options.includes("--ai") ? chooseWithCodex : undefined)));
}
