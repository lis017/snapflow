import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [baseline, evidenceDirectory, ...extraArgs] = process.argv.slice(2);
assert.ok(baseline && evidenceDirectory && !extraArgs.length,
  "Usage: node scripts/measure-broker-parallel.mjs BASELINE_WORKTREE NEW_EVIDENCE_DIRECTORY");
const candidate = fileURLToPath(new URL("../", import.meta.url));
assert.notEqual(resolve(baseline), resolve(candidate), "Use a separate baseline worktree");
const evidence = resolve(evidenceDirectory);
mkdirSync(evidence);
const rounds = [
  ["shared-serial", "isolated-parallel", "shared-parallel", "isolated-serial"],
  ["isolated-serial", "shared-parallel", "isolated-parallel", "shared-serial"],
  ["shared-parallel", "shared-serial", "isolated-serial", "isolated-parallel"],
];
const report = "target/surefire-reports/TEST-com.aiworkscheduler.reminder.ReminderBrokerIT.xml";
const fixedParallel = [
  "-Djunit.jupiter.execution.parallel.enabled=true",
  "-Djunit.jupiter.execution.parallel.config.strategy=fixed",
  "-Djunit.jupiter.execution.parallel.config.fixed.parallelism=2",
  "-Djunit.jupiter.execution.parallel.config.fixed.max-pool-size=2",
  "-Dbroker.it.overlap=true",
];

function run(round, arm) {
  const cwd = resolve(arm.startsWith("shared") ? baseline : candidate, "backend");
  const parallel = arm.endsWith("parallel");
  const reportPath = join(cwd, report);
  rmSync(reportPath, { force: true });
  const args = ["-B", "--no-transfer-progress", "-Dtest=ReminderBrokerIT",
    ...(parallel ? fixedParallel : ["-Djunit.jupiter.execution.parallel.enabled=false", "-Dbroker.it.overlap=false"]),
    "test"];
  const windows = process.platform === "win32";
  const path = join(evidence, `${round}-${arm}.log`);
  const fd = openSync(path, "wx");
  const start = performance.now();
  let result;
  try {
    result = spawnSync(windows ? "cmd.exe" : "sh", windows ? ["/d", "/c", "mvnw.cmd", ...args] : ["./mvnw", ...args],
      { cwd, stdio: ["ignore", fd, fd], timeout: 240_000, windowsHide: true });
  } finally {
    closeSync(fd);
  }
  const elapsedMs = Math.round(performance.now() - start);
  if (result.error) throw result.error;
  const log = readFileSync(path, "utf8");
  const pending = [...log.matchAll(/^BROKER_IT phase=pending mode=(\w+) database=(\w+) rows=(\d+)/gm)]
    .map(([, broker, database, count]) => ({ broker, database, rows: Number(count) }));
  const phases = [...log.matchAll(/^BROKER_IT phase=(\w+)(?: mode=(\w+))? elapsed_ms=(\d+)/gm)]
    .map(([, phase, mode, elapsed]) => ({ phase, ...(mode && { broker: mode }), elapsedMs: Number(elapsed) }));
  const suite = readFileSync(reportPath, "utf8").match(/<testsuite\b[^>]+>/)?.[0] ?? "";
  const counts = Object.fromEntries(["tests", "failures", "errors", "skipped"]
    .map((key) => [key, Number(suite.match(new RegExp(`\\b${key}="(\\d+)"`))?.[1])]));
  const outcome = { round, arm, elapsedMs, exit: result.status, ...counts, pending, phases };
  appendFileSync(join(evidence, "results.jsonl"), JSON.stringify(outcome) + "\n");
  console.log(JSON.stringify(outcome));

  assert.equal(counts.tests, 2, `Check ${path}`);
  assert.equal(counts.errors + counts.skipped, 0, `Unexpected test error in ${path}`);
  assert.deepEqual(pending.map(({ broker }) => broker).sort(), ["kafka", "rabbit"]);
  if (arm === "shared-parallel") {
    assert.notEqual(result.status, 0);
    assert.equal(counts.failures, 2);
    assert.ok((log.match(/outbox ownership at shared checkpoint/g) ?? []).length >= 2);
    assert.deepEqual(pending.map(({ rows }) => rows), [2, 2]);
    assert.equal(new Set(pending.map(({ database }) => database)).size, 1);
  } else {
    assert.equal(result.status, 0, `Check ${path}`);
    assert.equal(counts.failures, 0);
    assert.deepEqual(pending.map(({ rows }) => rows), [1, 1]);
    if (arm.startsWith("isolated")) {
      for (const { broker, database } of pending) assert.equal(database, `broker${broker}`);
    }
  }
}

for (const [index, order] of rounds.entries()) {
  for (const arm of order) run(index + 1, arm);
}
