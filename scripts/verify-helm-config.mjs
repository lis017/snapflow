import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const helm = process.env.HELM_CONFIG_HELM ?? "helm";
const chart = "deploy/helm/snapflow";
const rounds = Number(process.env.HELM_CONFIG_ROUNDS ?? 3);
const root = "helm-config-db";
const release = "snapflow";
const cookieOld = "HCONFIGA";
const cookieNew = "HCONFIGB";

async function command(program, args) {
  return (await run(program, args, { windowsHide: true, timeout: 150_000 })).stdout;
}
const k = (ns, ...args) => command("kubectl", ["-n", ns, ...args]);
function apply(ns, input) {
  const result = spawnSync("kubectl", ["-n", ns, "apply", "-f", "-"], {
    input, encoding: "utf8", windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.stderr);
}

function secret(ns, name, password) {
  apply(ns, JSON.stringify({
    apiVersion: "v1", kind: "Secret", metadata: { name }, immutable: true,
    stringData: { password },
  }));
}

async function bootProxy() {
  const process = spawn("kubectl", ["proxy", "--port=0", "--address=127.0.0.1"],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  const address = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("kubectl proxy unavailable")), 10_000);
    process.once("error", (error) => { clearTimeout(timeout); reject(error); });
    process.stdout.on("data", (chunk) => {
      const match = String(chunk).match(/127\.0\.0\.1:\d+/);
      if (match) { clearTimeout(timeout); resolve("http://" + match[0]); }
    });
  }).catch((error) => { process.kill(); throw error; });
  return { process, address };
}

async function probe(address, ns) {
  try {
    const response = await fetch(`${address}/api/v1/namespaces/${ns}/services/${release}:80/proxy/api/auth/csrf`, {
      signal: AbortSignal.timeout(2000), cache: "no-store",
    });
    const cookie = response.headers.get("set-cookie")?.match(/^([A-Za-z0-9_-]+)=/)?.[1] ?? null;
    const body = await response.json().catch(() => ({}));
    return { status: response.status, cookie, hasCsrf: typeof body.token === "string" };
  } catch {
    return { status: 0, cookie: null, hasCsrf: false };
  }
}

async function awaitCookie(address, ns, name) {
  const start = performance.now();
  for (;;) {
    const response = await probe(address, ns);
    if (response.status === 200 && response.hasCsrf && response.cookie === name) return;
    if (performance.now() - start > 20_000) throw new Error(`Cookie ${name} not observed: ${JSON.stringify(response)}`);
    await wait(200);
  }
}

async function podIds(ns) {
  const body = JSON.parse(await k(ns, "get", "pods", "-l", "app.kubernetes.io/instance=snapflow", "-o", "json"));
  return body.items.filter((item) => !item.metadata.deletionTimestamp).map((item) => item.metadata.uid).sort();
}

async function captureTraffic(address, ns, action) {
  const result = [];
  const start = performance.now();
  let complete = false;
  const requests = (async () => {
    do {
      const since = performance.now();
      result.push({ atMs: Math.round(since - start), ...await probe(address, ns) });
      await wait(Math.max(0, 250 - (performance.now() - since)));
    } while (!complete);
  })();
  try {
    await action();
  } finally {
    complete = true;
    await requests;
  }
  result.push({ atMs: Math.round(performance.now() - start), ...await probe(address, ns) });
  return result;
}

function serves(samples, ...names) {
  assert.ok(samples.length >= 2);
  const invalid = samples.filter((row) => row.status !== 200 || !row.hasCsrf || !names.includes(row.cookie));
  assert.deepEqual(invalid, []);
}

async function helmRelease(ns, source, cookie, secretName, time = "80s") {
  await command(helm, ["upgrade", "--install", release, source, "-n", ns, "--atomic", "--timeout", time,
    "--set-string", `database.url=jdbc:mysql://mysql.${root}.svc.cluster.local:3306/snapflow?allowPublicKeyRetrieval=true`,
    "--set-string", `database.existingSecret=${secretName}`, "--set-string", `appConfig.sessionCookieName=${cookie}`]);
}

// Derive the counterfactual from the same chart source: a ConfigMap envFrom with no Pod checksum.
async function controlChart(folder) {
  await cp(chart, folder, { recursive: true });
  const deployment = join(folder, "templates", "deployment.yaml");
  const source = await readFile(deployment, "utf8");
  const control = source.replace(/^      annotations:\r?\n        checksum\/runtime-config:.*\r?\n/m, "");
  assert.notEqual(source, control, "The comparison must remove the checksum");
  await writeFile(deployment, control);
}

const status = async (ns) => JSON.parse(await command(helm, ["status", release, "-n", ns, "-o", "json"]));
const deployment = async (ns) => JSON.parse(await k(ns, "get", "deployment", release, "-o", "json"));
const rollout = (ns) => k(ns, "rollout", "status", "deployment/snapflow", "--timeout=90s");

async function baselineTrial(round, address, temp, pw) {
  const ns = `helm-config-control-${round}`;
  await k(ns, "create", "namespace", ns);
  secret(ns, "mysql-v1", pw);
  await helmRelease(ns, temp, cookieOld, "mysql-v1");
  await awaitCookie(address, ns, cookieOld);
  const previous = await podIds(ns);
  const start = performance.now();
  await helmRelease(ns, temp, cookieNew, "mysql-v1");
  const samples = await captureTraffic(address, ns, () => wait(3000));
  const podChanged = JSON.stringify(await podIds(ns)) !== JSON.stringify(previous);
  const config = JSON.parse(await k(ns, "get", "configmap", "snapflow-runtime", "-o", "json"));
  assert.equal(config.data.SERVER_SERVLET_SESSION_COOKIE_NAME, cookieNew);
  assert.equal(podChanged, false);
  serves(samples, cookieOld);
  const upgradeAndObservationMs = Math.round(performance.now() - start);
  const restart = performance.now();
  await k(ns, "rollout", "restart", "deployment/snapflow");
  await rollout(ns);
  await awaitCookie(address, ns, cookieNew);
  console.log(JSON.stringify({
    mode: "baseline", round, configValue: cookieNew, observedBeforeRestart: cookieOld, podChanged, manualRestarts: 1,
    upgradeAndObservationMs, manualRecoveryMs: Math.round(performance.now() - restart), samples,
  }));
}

async function guardedTrial(round, address, pw) {
  const ns = `helm-config-guarded-${round}`;
  await k(ns, "create", "namespace", ns);
  secret(ns, "mysql-v1", pw);
  secret(ns, "mysql-v2-bad", randomUUID());
  await helmRelease(ns, chart, cookieOld, "mysql-v1");
  await awaitCookie(address, ns, cookieOld);
  const previous = await podIds(ns);
  let start = performance.now();
  const changeSamples = await captureTraffic(address, ns, async () => {
    await helmRelease(ns, chart, cookieNew, "mysql-v1");
    await awaitCookie(address, ns, cookieNew);
  });
  serves(changeSamples, cookieOld, cookieNew);
  assert.equal(changeSamples.at(-1).cookie, cookieNew);
  const current = await podIds(ns);
  assert.equal(current.length, 1);
  assert.notDeepEqual(current, previous);
  console.log(JSON.stringify({
    mode: "guarded-change", round, observedCookie: cookieNew, podChanged: true, manualRestarts: 0,
    upgradeToObservationMs: Math.round(performance.now() - start), samples: changeSamples,
  }));

  const checksum = (await deployment(ns)).spec.template.metadata.annotations["checksum/runtime-config"];
  await helmRelease(ns, chart, cookieNew, "mysql-v1");
  assert.equal((await deployment(ns)).spec.template.metadata.annotations["checksum/runtime-config"], checksum);
  assert.deepEqual(await podIds(ns), current);
  const before = await status(ns);
  await assert.rejects(helmRelease(ns, chart, "bad value", "mysql-v1"), /appConfig[./]sessionCookieName.*pattern/i);
  assert.equal((await status(ns)).version, before.version);
  assert.deepEqual(await podIds(ns), current);
  console.log(JSON.stringify({
    mode: "guarded-noop-schema", round, noopPodReplacements: 0, schemaRejected: true,
    schemaRevisionBefore: before.version, schemaRevisionAfter: (await status(ns)).version,
  }));

  start = performance.now();
  const faultSamples = await captureTraffic(address, ns, async () => {
    await assert.rejects(helmRelease(ns, chart, cookieNew, "mysql-v2-bad", "22s"), /rolled back due to atomic|has been rolled back/i);
    await rollout(ns);
  });
  const faultAndRollbackMs = Math.round(performance.now() - start);
  serves(faultSamples, cookieNew);
  const history = JSON.parse(await command(helm, ["history", release, "-n", ns, "-o", "json"]));
  assert.deepEqual(history.slice(-2).map((row) => row.status), ["failed", "deployed"]);
  assert.match(history.at(-2).description, /context deadline exceeded|timed out/i);
  assert.match(history.at(-1).description, /rollback/i);
  const passwordRef = (await deployment(ns)).spec.template.spec.containers[0].env
    .find((item) => item.name === "DB_PASSWORD").valueFrom.secretKeyRef;
  assert.equal(passwordRef.name, "mysql-v1");

  const recovered = await podIds(ns);
  await k(ns, "rollout", "restart", "deployment/snapflow");
  await rollout(ns);
  await awaitCookie(address, ns, cookieNew);
  assert.notDeepEqual(await podIds(ns), recovered);
  await command(helm, ["test", release, "-n", ns, "--timeout", "55s"]);
  console.log(JSON.stringify({
    mode: "guarded-rollback", round, injectSecretRef: "mysql-v2-bad", restoredSecretRef: passwordRef.name,
    failedRevision: history.at(-2).revision, rollbackRevision: history.at(-1).revision, faultAndRollbackMs,
    recoveredOnFreshPod: true, helmSmokePassed: true, samples: faultSamples,
  }));
}

assert.ok(process.env.KUBECONFIG, "Set an isolated kind KUBECONFIG");
assert.match((await k(root, "config", "current-context")).trim(), /^kind-snapflow-(helm-config|release-lab)$/);
assert.ok(Number.isInteger(rounds) && rounds >= 1, "HELM_CONFIG_ROUNDS must be a positive integer");
const pw = randomUUID();
const temp = await mkdtemp(join(tmpdir(), "helm-control-"));
const { address, process: proxy } = await bootProxy();
try {
  await k(root, "create", "namespace", root);
  secret(root, "mysql-credentials", pw);
  const mysql = (await readFile("deploy/kubernetes/workloads.yaml", "utf8")).split(/^---\s*$/m)
    .filter((item) => /^  name: mysql\s*$/m.test(item)).join("\n---\n");
  apply(root, mysql);
  await k(root, "rollout", "status", "deployment/mysql", "--timeout=120s");
  await controlChart(temp);
  for (let round = 1; round <= rounds; round++) {
    await baselineTrial(round, address, temp, pw);
    await guardedTrial(round, address, pw);
  }
} finally {
  proxy.kill();
  await rm(temp, { recursive: true, force: true });
}
