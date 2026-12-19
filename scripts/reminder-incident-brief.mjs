import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const checks = Object.freeze({
  RELAY_BACKLOG: "릴레이 상태와 브로커 연결을 확인한다.",
  PROVIDER_RETRY: "메일 공급자의 재시도 응답 유형과 다음 시도를 확인한다.",
  PROVIDER_REJECTED: "메일 공급자의 비재시도 응답 유형을 확인한다.",
  RETRY_EXHAUSTED: "재시도 이력과 발송 유효 시간을 확인한다.",
  EXPIRED: "예약 기준 시각과 발송 유효 시간을 확인한다.",
  RECIPIENT_BLOCKED: "수신 허용 설정을 확인한다.",
});

export async function proposeCheck(diagnosis, choose) {
  const candidates = diagnosis.candidates
    .filter(({ code }) => Object.hasOwn(checks, code))
    .map(({ code, count }) => ({ code, count }));
  if (!candidates.length) return { source: "fallback", nextCheck: "운영 신호 수집 상태를 확인한다." };
  let selected = candidates[0].code;
  let source = "fallback";
  if (choose) {
    try {
      const reply = await choose({ verdict: diagnosis.verdict, candidates, evidence: diagnosis.evidence });
      if (candidates.some(({ code }) => code === reply?.check)) {
        selected = reply.check;
        source = "model";
      }
    } catch {
      // Preserve the rule-based next check when model access or output validation fails.
    }
  }
  return { source, checkCode: selected, nextCheck: checks[selected] };
}

const aggregateInstructions = [
  "Pick the first read-only check for a delayed email reminder from candidate codes.",
  "These aggregate observations provide leads. Do not diagnose an individual delivery or use tools.",
  "If an outbox is accumulating and its oldest row is over 60 seconds, prioritize checking the relay.",
];

export async function chooseWithCodex(facts, instructions = aggregateInstructions) {
  const executable = process.env.SNAPFLOW_CODEX_EXECUTABLE ?? "codex";
  const folder = await mkdtemp(join(tmpdir(), "snapflow-incident-"));
  const schema = join(folder, "schema.json");
  const result = join(folder, "result.json");
  try {
    await writeFile(schema, JSON.stringify({
      type: "object", properties: { check: { type: "string", enum: facts.candidates.map(({ code }) => code) } },
      required: ["check"], additionalProperties: false,
    }));
    const message = [...instructions, JSON.stringify(facts)].join("\n");
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !/^CODEX_/i.test(name) && !/(KEY|TOKEN|SECRET|PASSWORD)/i.test(name)));
    await new Promise((resolve, reject) => {
      const child = spawn(executable, ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral",
        "--ignore-user-config", "--ignore-rules", "--output-schema", schema, "--output-last-message", result, "-"],
      { cwd: folder, env, windowsHide: true, stdio: ["pipe", "ignore", "ignore"], timeout: 45_000 });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve() : reject(new Error("Incident model failed")));
      child.stdin.on("error", reject);
      child.stdin.end(message);
    });
    return JSON.parse(await readFile(result, "utf8"));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
