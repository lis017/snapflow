import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { workload } from "../deploy/gitops/workload.mjs";

const exec = promisify(execFile);
const run = async (command, ...args) => (await exec(command, args, {
  windowsHide: true, timeout: 150_000,
})).stdout.trim();
const kubectl = (...args) => run("kubectl", ...args);
const k = (ns, ...args) => kubectl("-n", ns, ...args);
const maxRounds = Number(process.env.ARGO_GITOPS_ROUNDS ?? 3);
const mode = process.argv[2] ?? "baseline";
const elapsed = (start) => Math.round(performance.now() - start);
const appState = async (name) => JSON.parse(await k("argocd", "get", "application", name, "-o", "json")).status;
const spec = async (ns) => JSON.parse(await k(ns, "get", "deployment", "release-live", "-o", "json"));

function apply(ns, items) {
  const result = spawnSync("kubectl", ["-n", ns, "apply", "-f", "-"], {
    input: JSON.stringify({ apiVersion: "v1", kind: "List", items }),
    encoding: "utf8", windowsHide: true, timeout: 20_000,
  });
  if (result.status !== 0) throw new Error(result.stderr || String(result.error));
}

async function proxy() {
  const child = spawn("kubectl", ["proxy", "--address=127.0.0.1", "--port=0"],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  try {
    const origin = await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("kubectl proxy timed out")), 10_000);
      child.once("error", (error) => { clearTimeout(deadline); reject(error); });
      child.stdout.once("data", (chunk) => {
        clearTimeout(deadline);
        const address = String(chunk).match(/127\.0\.0\.1:\d+/)?.[0];
        if (address) resolve("http://" + address);
        else reject(new Error("kubectl proxy did not publish a loopback address"));
      });
    });
    return { child, origin };
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function eventually(label, check, timeout = 70_000) {
  const start = performance.now();
  while (elapsed(start) < timeout) {
    const result = await check();
    if (result) return result;
    await delay(350);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function request(origin, ns, role = "live", route = "contract") {
  const target = `${origin}/api/v1/namespaces/${ns}/services/release-${role}:80/proxy/${route}`;
  try {
    const result = await fetch(target, { signal: AbortSignal.timeout(1700), cache: "no-store" });
    const payload = route ? await result.json().catch(() => ({})) : {};
    return { status: result.status, release: payload?.release ?? null, schema: payload?.schema ?? null };
  } catch {
    return { status: 0, release: null, schema: null };
  }
}

const matches = (row, release, schema = 1) => row.status === 200 && row.release === release && row.schema === schema;
const waitRelease = (origin, ns, release, schema) => eventually(`${ns} ${release}`,
  async () => matches(await request(origin, ns), release, schema));

async function monitor(origin, ns, action) {
  const start = performance.now();
  const rows = [];
  let done = false;
  const sample = async () => {
    do {
      const started = performance.now();
      rows.push({ atMs: elapsed(start), ...await request(origin, ns) });
      if (!done) await delay(Math.max(0, 300 - elapsed(started)));
    } while (!done);
  };
  const sampling = sample();
  try {
    await action();
  } finally {
    done = true;
    await sampling;
  }
  rows.push({ atMs: elapsed(start), ...await request(origin, ns) });
  return rows;
}

async function baseline(origin, ns, round) {
  apply(ns, workload("blue", false));
  await waitRelease(origin, ns, "blue");
  await k(ns, "scale", "deployment/release-live", "--replicas=0");
  await eventually("live disruption", async () => !(await request(origin, ns)).release, 12_000);
  const driftSamples = await monitor(origin, ns, () => delay(8000));
  assert.ok(driftSamples.every((row) => !matches(row, "blue")));
  const healStart = performance.now();
  apply(ns, workload("blue", false));
  await waitRelease(origin, ns, "blue");
  const manualRecoveryMs = elapsed(healStart);

  const badSamples = await monitor(origin, ns, async () => {
    apply(ns, workload("bad", false));
    await waitRelease(origin, ns, "bad", 0);
    assert.equal((await request(origin, ns, "live", "")).status, 200);
    await delay(3000);
  });
  assert.ok(badSamples.some((row) => matches(row, "bad", 0)));
  apply(ns, workload("blue", false));
  await waitRelease(origin, ns, "blue");
  apply(ns, workload("green", false));
  await waitRelease(origin, ns, "green");
  const rollbackStart = performance.now();
  apply(ns, workload("blue", false));
  await waitRelease(origin, ns, "blue");
  console.log(JSON.stringify({ mode, round, manualDriftCommands: 1, manualRecoveryMs,
    driftSamples, badSamples, normalPromotion: true, previousReleaseRecoveredMs: elapsed(rollbackStart) }));
}

async function repository(folder, address, round) {
  const name = `trial-${round}.git`;
  const bare = join(folder, name);
  const workspace = join(folder, `working-${round}`);
  await mkdir(workspace);
  const git = (...args) => run("git", "-C", workspace, ...args);
  await run("git", "init", "--bare", "-q", "--initial-branch=main", bare);
  await git("init", "-q", "--initial-branch=main");
  await git("config", "user.name", "GitOps fixture");
  await git("config", "user.email", "gitops@example.test");
  await git("config", "commit.gpgsign", "false");
  await git("remote", "add", "origin", bare);
  const publish = async () => {
    const sha = await git("rev-parse", "HEAD");
    await git("push", "-q", "origin", "HEAD:refs/heads/main");
    return sha;
  };
  return {
    url: `git://${address}:9418/${name}`,
    release: async (version) => {
      for (const item of workload(version, true)) {
        await writeFile(join(workspace, `${item.kind}-${item.metadata.name}.json`), JSON.stringify(item));
      }
      await git("add", ".");
      await git("commit", "-qm", `Release ${version}`);
      return publish();
    },
    revert: async () => {
      await git("revert", "--no-edit", "HEAD");
      return publish();
    },
  };
}

function enroll(ns, url) {
  const server = "https://kubernetes.default.svc";
  apply("argocd", [
    { apiVersion: "argoproj.io/v1alpha1", kind: "AppProject", metadata: { name: ns },
      spec: { sourceRepos: [url], destinations: [{ server, namespace: ns }], clusterResourceWhitelist: [],
        namespaceResourceWhitelist: [
          { group: "", kind: "Service" },
          { group: "apps", kind: "Deployment" },
          { group: "batch", kind: "Job" },
        ],
      } },
    { apiVersion: "argoproj.io/v1alpha1", kind: "Application", metadata: { name: ns },
      spec: { project: ns, source: { repoURL: url, path: ".", targetRevision: "main" },
        destination: { server, namespace: ns },
        syncPolicy: { automated: { prune: true, selfHeal: true, allowEmpty: false }, retry: { limit: 0 } },
      } },
  ]);
}

async function waitRevision(ns, sha, failed = false) {
  try {
    return await eventually(`${ns} operation for ${sha.slice(0, 8)}`, async () => {
      const status = await appState(ns);
      const operation = status?.operationState;
      if (operation?.syncResult?.revision !== sha) return false;
      if (failed) return ["Failed", "Error"].includes(operation.phase) && operation;
      if (["Failed", "Error"].includes(operation.phase)) throw new Error(operation.message);
      return operation.phase === "Succeeded" && status.sync?.revision === sha && status.sync?.status === "Synced";
    });
  } catch (error) {
    const status = await appState(ns).catch(() => null);
    console.error(JSON.stringify({ app: ns, conditions: status?.conditions,
      phase: status?.operationState?.phase, message: status?.operationState?.message }));
    throw error;
  }
}

function assertHealthy(rows, ...versions) {
  assert.ok(rows.length >= 2);
  assert.deepEqual(rows.filter((row) => !versions.some((version) => matches(row, version))), []);
}

async function guarded(origin, ns, round, git) {
  const blue = await git.release("blue");
  enroll(ns, git.url);
  await waitRevision(ns, blue);
  await waitRelease(origin, ns, "blue");
  const healStart = performance.now();
  const driftSamples = await monitor(origin, ns, async () => {
    await k(ns, "scale", "deployment/release-live", "--replicas=0");
    await eventually("self-healed live", async () => (await spec(ns)).spec.replicas === 1 &&
      matches(await request(origin, ns), "blue"));
  });
  const automaticRecoveryMs = elapsed(healStart);
  const original = (await spec(ns)).metadata.generation;
  let bad;
  let failed;
  const badSamples = await monitor(origin, ns, async () => {
    bad = await git.release("bad");
    failed = await waitRevision(ns, bad, true);
    assert.equal((await request(origin, ns, "preview", "")).status, 200);
    assert.ok(matches(await request(origin, ns, "preview"), "bad", 0));
    assert.match(await k(ns, "logs", "job/verify-preview"), /Preview contract failed for bad/);
    assert.equal((await spec(ns)).metadata.generation, original);
  });
  assertHealthy(badSamples, "blue");

  const undoBad = await git.revert();
  await waitRevision(ns, undoBad);
  await waitRelease(origin, ns, "blue");
  let green;
  const promoteSamples = await monitor(origin, ns, async () => {
    green = await git.release("green");
    await waitRevision(ns, green);
    await waitRelease(origin, ns, "green");
  });
  assertHealthy(promoteSamples, "blue", "green");
  const rollbackStart = performance.now();
  let undoGreen;
  const rollbackSamples = await monitor(origin, ns, async () => {
    undoGreen = await git.revert();
    await waitRevision(ns, undoGreen);
    await waitRelease(origin, ns, "blue");
  });
  assertHealthy(rollbackSamples, "green", "blue");
  console.log(JSON.stringify({ mode, round, manualDriftCommands: 0, automaticRecoveryMs,
    driftSamples, badSamples, promoteSamples, rollbackSamples, previousReleaseRecoveredMs: elapsed(rollbackStart),
    normalPromotion: true, badPhase: failed.phase, badPreviewReadiness: 200,
    revisions: { blue, bad, undoBad, green, undoGreen } }));
}

assert.ok(process.env.KUBECONFIG, "Set a dedicated KUBECONFIG for this experiment");
assert.equal(await kubectl("config", "current-context"), "kind-snapflow-argo-lab");
assert.ok(Number.isInteger(maxRounds) && maxRounds > 0 && maxRounds <= 10);
assert.ok(["baseline", "guarded"].includes(mode));
const { child, origin } = await proxy();
let folder;
let web;
try {
  let address;
  if (mode === "guarded") {
    folder = await mkdtemp(join(tmpdir(), "snapflow-gitops-"));
    // On POSIX, match the owner of the bind-mounted repositories and their private parent directory.
    const owner = process.getuid ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
    web = await run("docker", "run", "--rm", "-d", "--network", "kind", "--label", "snapflow.lab=argocd",
      ...owner,
      "--mount", `type=bind,source=${folder},target=/git,readonly`, "node:24",
      "git", "daemon", "--verbose", "--reuseaddr", "--export-all", "--base-path=/git", "--port=9418", "/git");
    address = await run("docker", "inspect", "-f", "{{.NetworkSettings.Networks.kind.IPAddress}}", web);
    assert.match(address, /^\d+\.\d+\.\d+\.\d+$/);
  }
  for (let round = 1; round <= maxRounds; round++) {
    const ns = `gitops-${mode}-${round}`;
    await kubectl("create", "namespace", ns);
    if (mode === "baseline") await baseline(origin, ns, round);
    else await guarded(origin, ns, round, await repository(folder, address, round));
  }
} catch (error) {
  if (web) console.error(await run("docker", "logs", "--tail", "12", web).catch(() => ""));
  throw error;
} finally {
  child.kill();
  if (web) await run("docker", "stop", web);
  if (folder) await rm(folder, { recursive: true, force: true });
}
