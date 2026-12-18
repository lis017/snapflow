import { pathToFileURL } from "node:url";
import { chooseWithCodex, proposeCheck } from "./reminder-incident-brief.mjs";

const job = 'job="snapflow"';
const registry = {
  scrape: [`up{${job}}`, "up"],
  backlog: [`snapflow_reminder_outbox_pending{${job}}`, "snapflow_reminder_outbox_pending"],
  age: [`snapflow_reminder_outbox_oldest_seconds{${job}}`, "snapflow_reminder_outbox_oldest_seconds"],
  outcomes: [`snapflow_reminder_outcomes_last_hour{${job}}`, "snapflow_reminder_outcomes_last_hour"],
};
const reasons = {
  PROVIDER_RETRY: "메일 공급자가 재시도 응답을 반환함",
  PROVIDER_REJECTED: "메일 공급자가 발송을 거절함",
  RETRY_EXHAUSTED: "알림 재시도 한도 또는 발송 가능 시간이 소진됨",
  EXPIRED: "발송 전 알림 유효 시간이 지남",
  RECIPIENT_BLOCKED: "알림 수신 허용 조건에 맞지 않음",
};

export async function prometheusQuery(base, expression) {
  const url = new URL("/api/v1/query", base);
  url.searchParams.set("query", expression);
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Prometheus request failed (${response.status})`);
  const body = await response.json();
  if (body.status !== "success" || body.data?.resultType !== "vector") {
    throw new Error("Prometheus did not return an instant vector");
  }
  return body.data.result;
}

export async function diagnose(query, method = "top-down") {
  let queries = 0;
  const run = (expression) => { queries++; return query(expression); };
  const inconclusive = (reason) => ({ verdict: "미확정", reason, queries, candidates: [], scope: "최근 1시간 집계" });
  const definitions = Object.values(registry);
  let rows;
  if (method === "top-down") {
    rows = await run(`{job="snapflow",__name__=~"${definitions.map(([, name]) => name).join("|")}"}`);
  } else if (method === "sequential") {
    rows = [];
    for (const [expression] of definitions) rows.push(...await run(expression));
  } else {
    throw new Error("Unknown diagnosis method");
  }

  const value = (metric, reason) => {
    const found = rows.filter((row) => row.metric.__name__ === metric &&
      (reason === undefined || row.metric.reason === reason));
    if (found.length !== 1 || !Array.isArray(found[0].value)) return null;
    const parsed = Number(found[0].value[1]);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };

  if (value("up") !== 1) return inconclusive("스크랩 대상이 없거나 비정상 또는 단일 대상 조건을 충족하지 않음");
  const pending = value(registry.backlog[1]);
  const age = value(registry.age[1]);
  const counts = Object.keys(reasons).map((reason) => [reason, value(registry.outcomes[1], reason)]);
  const accepted = value(registry.outcomes[1], "ACCEPTED");
  if ([pending, age, accepted, ...counts.map(([, count]) => count)].includes(null)) {
    return inconclusive("필수 운영 신호 일부가 누락되었거나 여러 대상의 데이터가 섞임");
  }

  const candidates = counts.filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([code, count]) => ({ code, reason: reasons[code], count }));
  if (pending > 0 && age >= 60) {
    candidates.unshift({ code: "RELAY_BACKLOG", reason: "이벤트 릴레이가 60초 이상 지연됨", count: pending });
  }
  return {
    verdict: candidates.length === 1 ? "우선 확인" : "미확정",
    reason: candidates.length ? "집계 신호에 근거한 점검 후보" : "현재 원인 후보를 지지하는 신호 없음",
    queries, candidates, evidence: { pending, oldestSeconds: age, accepted }, scope: "최근 1시간 집계",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const base = process.env.PROMETHEUS_URL ?? "http://127.0.0.1:19090";
    const diagnosis = await diagnose((expression) => prometheusQuery(base, expression),
      process.argv.includes("sequential") ? "sequential" : "top-down");
    const brief = await proposeCheck(diagnosis, process.argv.includes("--ai") ? chooseWithCodex : undefined);
    console.log(JSON.stringify({ ...diagnosis, brief }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ verdict: "미확정", reason: error.message }));
    process.exitCode = 1;
  }
}
