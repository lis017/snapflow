import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { workload } from "../deploy/gitops/workload.mjs";
import { promoteFleet } from "../deploy/gitops/promote-fleet.mjs";
import { rolloutPhases } from "../deploy/gitops/rollout-phases.mjs";
import rollingStrategy from "../deploy/gitops/fleet-strategy.json" with { type: "json" };

const exec = promisify(execFile);
const [mode = "baseline", capArgument] = process.argv.slice(2);
const matrix = mode === "matrix";
const timing = mode === "timing";
const traceTiming = timing && process.env.ARGO_FLEET_PHASE_TRACE !== "0";
const splitTargets = matrix || timing;
const staged = mode === "rolling" || splitTargets;
const syncDriver = process.env.ARGO_FLEET_SYNC_DRIVER ?? "application";
const nativeRollingSync = staged && syncDriver === "rolling";
const configuredCap = rollingStrategy.rollingSync.steps[1].maxUpdate;
const requestedCap = Number(capArgument ?? configuredCap);
const rounds = Number(process.env.ARGO_FLEET_ROUNDS ?? 3);
const fromCase = Number(process.env.ARGO_FLEET_FROM_CASE ?? 1);
const restartController = process.env.ARGO_FLEET_RESTART_AFTER_FAILURE === "1";
const settleMs = 12_000;
const slots = ["canary", "east", "west", "central"];
const server = "https://kubernetes.default.svc";
const run = async (exe, ...args) => (await exec(exe, args, {
  windowsHide: true, timeout: exe === "docker" && args[0] === "run" ? 120_000 : 20_000,
  maxBuffer: 4 * 1024 * 1024,
})).stdout.trim();
let retriedReads = 0;
let retriedApplies = 0;
const isTransient = output =>
  /invalid pointer address|connection reset by peer|unexpected EOF/i.test(output ?? "");
async function kubectl(...args) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run("kubectl", ...args);
    } catch (error) {
      if (attempt === 2 || !args.some(arg => arg === "get" || arg === "logs") || !isTransient(error.stderr)) throw error;
      retriedReads++;
      await delay(250 * (attempt + 1));
    }
  }
}
const argocd = (...args) => kubectl("-n", "argocd", ...args);
const time = start => Math.round(performance.now() - start);

async function apply(...items) {
  const input = JSON.stringify({ apiVersion: "v1", kind: "List", items });
  for (let attempt = 0; ; attempt++) {
    const result = spawnSync("kubectl", ["-n", "argocd", "apply", "-f", "-"], {
      input, encoding: "utf8", windowsHide: true, timeout: 20_000,
    });
    if (result.status === 0) return;
    // Retry exactly the same declarative state when discovery fails before a write.
    if (attempt === 2 || !result.stderr?.includes("error validating data: Get") || !isTransient(result.stderr)) {
      throw new Error(result.stderr || String(result.error));
    }
    retriedApplies++;
    await delay(250 * (attempt + 1));
  }
}

async function until(label, check, timeout = 150_000) {
  const start = performance.now();
  while (time(start) < timeout) {
    const found = await check();
    if (found) return found;
    await delay(420);
  }
  throw new Error("Timed out: " + label);
}

async function makeRepo(folder, address, name) {
  const bare = join(folder, name + ".git");
  const work = join(folder, name);
  await mkdir(work);
  const git = (...args) => run("git", "-C", work, ...args);
  await run("git", "init", "--bare", "-q", "--initial-branch=main", bare);
  await git("init", "-q", "--initial-branch=main");
  await git("config", "user.name", "Fleet fixture");
  await git("config", "user.email", "fleet@example.invalid");
  await git("config", "commit.gpgsign", "false");
  await git("remote", "add", "origin", bare);
  const paths = splitTargets ? ["canary", "followers"] : ["."];
  await Promise.all(paths.map(path => mkdir(join(work, path), { recursive: true })));
  const publish = async () => {
    await git("push", "-q", "origin", "HEAD:refs/heads/main");
    return git("rev-parse", "HEAD");
  };
  return {
    url: "git://" + address + ":9418/" + name + ".git",
    async release(version, followerVersion = version) {
      for (const path of paths) {
        const release = path === "followers" ? followerVersion : version;
        for (const resource of workload(release, true, { trace: traceTiming })) {
          await writeFile(join(work, path, resource.kind + "-" + resource.metadata.name + ".json"),
            JSON.stringify(resource));
        }
      }
      await git("add", ".");
      await git("commit", "-qm", "Release " + version);
      return publish();
    },
    async revert(revision = "HEAD") {
      await git("revert", "--no-edit", revision);
      return publish();
    },
  };
}

function project(name, url, namespaces) {
  return { apiVersion: "argoproj.io/v1alpha1", kind: "AppProject", metadata: { name },
    spec: { sourceRepos: [url], destinations: namespaces.map(namespace => ({ server, namespace })),
      clusterResourceWhitelist: [],
      namespaceResourceWhitelist: [
        { group: "", kind: "Service" }, { group: "apps", kind: "Deployment" },
        { group: "batch", kind: "Job" },
      ] } };
}

function fixture(name, url, pins, cap) {
  // The pin publisher releases one approved cohort, so the application
  // controller can sync changed pins directly instead of scheduling them twice.
  const strategy = nativeRollingSync ? structuredClone(rollingStrategy) : { type: "AllAtOnce" };
  if (nativeRollingSync) strategy.rollingSync.steps[1].maxUpdate = cap;
  return { apiVersion: "argoproj.io/v1alpha1", kind: "ApplicationSet",
    metadata: { name },
    spec: {
      goTemplate: true,
      goTemplateOptions: ["missingkey=error"],
      generators: [{ list: { elements: slots.map(slot => ({
        name: name + "-" + slot, stage: slot === "canary" ? "canary" : "followers",
        revision: pins[name + "-" + slot],
      })) } }],
      strategy,
      ...(splitTargets ? { syncPolicy: { preserveResourcesOnDeletion: true } } : {}),
      template: {
        metadata: { name: "{{.name}}", labels: { "snapflow-lab": name, "release-stage": "{{.stage}}" } },
        spec: { project: name, source: { repoURL: url, path: splitTargets ? "{{.stage}}" : ".", targetRevision: "{{.revision}}" },
          destination: { server, namespace: "{{.name}}" },
          syncPolicy: nativeRollingSync ? { retry: { limit: 0 } }
            : { retry: { limit: 0 }, automated: { prune: false, selfHeal: false } },
        },
      },
    } };
}

function deployment(namespace, role) {
  return kubectl("-n", namespace, "get", "deployment", "release-" + role, "-o", "json")
    .then(JSON.parse).then(item => ({
      uid: item.metadata.uid, generation: item.metadata.generation,
      version: item.spec.template.spec.containers[0].env.find(entry => entry.name === "VERSION").value,
    }));
}

async function contract(namespace, role = "live") {
  const path = "/api/v1/namespaces/" + namespace + "/services/release-" + role + ":80/proxy/contract";
  return JSON.parse(await kubectl("--request-timeout=3s", "get", "--raw", path));
}

async function applications(name) {
  const output = JSON.parse(await argocd("get", "applications", "-l", "snapflow-lab=" + name, "-o", "json"));
  return Object.fromEntries(output.items.map(app => {
    const status = app.status ?? {};
    const operation = status.operationState ?? {};
    return [app.metadata.name, { revision: operation.syncResult?.revision,
      desired: app.spec.source.targetRevision, comparedRevision: status.sync?.revision,
      automated: Boolean(app.spec.syncPolicy?.automated),
      requested: operation.operation?.sync?.revision, phase: operation.phase,
      startedAt: operation.startedAt, finishedAt: operation.finishedAt,
      health: status.health?.status, synced: status.sync?.status,
    }];
  }));
}

const ok = (row, sha) => row?.revision === sha && row.comparedRevision === sha && row.phase === "Succeeded"
  && row.health === "Healthy" && row.synced === "Synced";
const failed = (row, sha) => row?.revision === sha && ["Failed", "Error"].includes(row.phase);
const touched = (row, sha) => row?.revision === sha || row?.requested === sha;

function peakConcurrent(states) {
  const events = Object.values(states).flatMap(row => {
    const start = Date.parse(row.startedAt);
    const end = Date.parse(row.finishedAt);
    assert.ok(Number.isFinite(start) && end > start, "expected timestamped sync interval");
    return [[start, 1], [end, -1]];
  }).sort(([left, a], [right, b]) => left - right || a - b);
  let active = 0;
  let peak = 0;
  for (const [, delta] of events) peak = Math.max(peak, active += delta);
  return peak;
}

async function verifyServing(names, version) {
  await Promise.all(names.map(async ns => assert.deepEqual(await contract(ns), { release: version, schema: 1 })));
}

async function followerFailure({ name, names, cap, git, advance, capture, green }) {
  const [canary, ...followers] = names;
  const before = await capture("live");
  const previewBefore = await capture("preview");
  const mixed = await git.release("amber", "bad");
  const mixedResult = await advance(mixed, ns => ns === canary ? "amber" : "bad");
  assert.deepEqual(mixedResult.failed, followers.slice(0, cap));

  const affected = new Set();
  const observed = performance.now();
  let observations = 0;
  let states;
  do {
    states = await applications(name);
    assert.ok(ok(states[canary], mixed), "follower-fault candidate must pass the canary");
    assert.ok(Object.values(states).every(row => row.automated === !nativeRollingSync));
    for (const ns of followers) {
      if (touched(states[ns], mixed)) affected.add(ns);
      const attempted = mixedResult.failed.includes(ns);
      assert.equal(states[ns].desired, attempted ? mixed : green);
    }
    await Promise.all([verifyServing([canary], "amber"), verifyServing(followers, "green")]);
    observations++;
    if (time(observed) < settleMs) await delay(650);
  } while (time(observed) < settleMs);
  const observationMs = time(observed);
  const previewAfter = await capture("preview");
  const after = await capture("live");
  const changedPreviews = followers.filter(ns => previewAfter[ns].generation !== previewBefore[ns].generation);
  assert.equal(affected.size, cap);
  assert.deepEqual(changedPreviews, followers.filter(ns => affected.has(ns)));
  assert.ok(changedPreviews.every(ns => failed(states[ns], mixed)));
  assert.ok(Date.parse(states[canary].finishedAt) <= Math.min(...changedPreviews
    .map(ns => Date.parse(states[ns].startedAt))));
  const previewContracts = Object.fromEntries(await Promise.all(followers.map(async ns =>
    [ns, await contract(ns, "preview")])));
  for (const [ns, row] of Object.entries(previewContracts)) {
    assert.deepEqual(row, affected.has(ns) ? { release: "bad", schema: 0 } : { release: "green", schema: 1 });
    assert.deepEqual(after[ns], before[ns], "failed follower must retain the live Deployment");
  }
  assert.equal(after[canary].version, "amber");

  const revertStarted = performance.now();
  const undo = await git.revert();
  const untouched = followers.filter(ns => !affected.has(ns));
  assert.deepEqual((await advance(undo, () => "green", untouched)).failed, []);
  const recovered = await until(name + " follower fault revert", async () => {
    const rows = await applications(name);
    return names.every(ns => rows[ns]?.comparedRevision === undo && rows[ns].synced === "Synced"
      && rows[ns].health === "Healthy"
      && ((ns !== canary && !affected.has(ns)) || ok(rows[ns], undo))) && rows;
  });
  await verifyServing(names, "green");
  await Promise.all(names.map(async ns =>
    assert.deepEqual(await contract(ns, "preview"), { release: "green", schema: 1 })));
  return { sha: mixed, undo, operations: [...affected], changedPreviews, previewContracts, states,
    before, after, observations, observationMs, recovered, recoveryMs: time(revertStarted) };
}

async function removeTrial(name, names) {
  await argocd("delete", "applicationset", name, "--cascade=foreground", "--wait=false");
  await until(name + " apps removed", async () => Object.keys(await applications(name)).length === 0);
  await argocd("delete", "appproject", name, "--wait=false");
  await kubectl("delete", "namespaces", ...names, "--wait=false");
  await until(name + " namespaces removed", async () => {
    const remaining = await kubectl("get", "namespaces", ...names, "--ignore-not-found", "-o", "name");
    return !remaining;
  });
}

async function trial(folder, address, round, cap, position = null) {
  const readsBefore = retriedReads;
  const appliesBefore = retriedApplies;
  const cohort = matrix ? "width-" + cap : restartController ? "restart" : mode;
  const name = "fleet-" + cohort + "-" + round;
  const names = slots.map(slot => name + "-" + slot);
  const [canary, ...followers] = names;
  await Promise.all(names.map(ns => kubectl("create", "namespace", ns)));
  const git = await makeRepo(folder, address, name);
  const blue = await git.release("blue");
  const all = sha => Object.fromEntries(names.map(ns => [ns, sha]));
  let pins = all(blue);
  const publish = next => apply(fixture(name, git.url, next, cap));
  const advance = async (sha, versionFor, noOp = [], trace) => {
    if (!staged) {
      await publish(all(sha));
      return { failed: [] }; // AllAtOnce retains the control arm's independent observations.
    }
    let sentAt;
    let publishMs;
    const result = await promoteFleet({
      canary, followers, cap, current: pins, revision: sha,
      async publish(next) {
        sentAt = performance.now();
        await publish(next);
        publishMs = time(sentAt);
      },
      async verify(batch, revision) {
        const states = await until(name + " cohort " + batch.join(","), async () => {
          const rows = await applications(name);
          return batch.every(ns => {
            const row = rows[ns];
            return failed(row, revision) || ok(row, revision)
              || (noOp.includes(ns) && row?.comparedRevision === revision
                && row.synced === "Synced" && row.health === "Healthy");
          }) && rows;
        });
        const failures = batch.filter(ns => failed(states[ns], revision));
        // Never issue the next pins on a failure or a stale/unhealthy HTTP contract.
        const checkStarted = performance.now();
        await Promise.all(batch.filter(ns => !failures.includes(ns))
          .map(ns => verifyServing([ns], versionFor(ns))));
        if (trace) trace.push({
          names: batch, publishMs, liveHttpMs: time(checkStarted), acceptedMs: time(sentAt),
          operations: Object.fromEntries(batch.map(ns => [ns, states[ns]])),
        });
        return failures;
      },
    });
    pins = result.pins;
    return result;
  };
  await apply(project(name, git.url, names), fixture(name, git.url, pins, cap));
  const successful = async (sha, label) => until(name + " " + label, async () => {
    const states = await applications(name);
    return names.every(ns => ok(states[ns], sha)) && states;
  });
  await successful(blue, "blue");
  await verifyServing(names, "blue");
  const capture = async (role) => Object.fromEntries(await Promise.all(names.map(async ns => [ns, await deployment(ns, role)])));
  const initialPreview = await capture("preview");
  const initialLive = await capture("live");

  const bad = await git.release("bad");
  const expected = staged ? names.slice(0, 1) : names;
  const badResult = await advance(bad, () => "bad");
  if (staged) assert.deepEqual(badResult.failed, expected);
  await until(name + " failures", async () => {
    const rows = await applications(name);
    return expected.every(ns => failed(rows[ns], bad));
  });
  if (restartController) {
    await argocd("rollout", "restart", "deployment/argocd-applicationset-controller");
    await argocd("rollout", "status", "deployment/argocd-applicationset-controller", "--timeout=15s");
  }
  const badOperations = new Set();
  const observed = performance.now();
  let observations = 0;
  do {
    const rows = await applications(name);
    assert.equal(Object.keys(rows).length, names.length);
    if (staged) {
      assert.ok(Object.values(rows).every(row => row.automated === !nativeRollingSync));
      assert.ok(followers.every(ns => rows[ns]?.desired === blue));
    }
    for (const [ns, row] of Object.entries(rows)) if (touched(row, bad)) badOperations.add(ns);
    await verifyServing(names, "blue");
    observations++;
    if (time(observed) < settleMs) await delay(650);
  } while (time(observed) < settleMs);
  const badObservationMs = time(observed);
  const previewAfterBad = await capture("preview");
  const liveAfterBad = await capture("live");
  const changedPreviews = names.filter(ns => previewAfterBad[ns].generation !== initialPreview[ns].generation);
  const previewFailures = Object.fromEntries(await Promise.all(changedPreviews.map(async ns => [ns, await contract(ns, "preview")])));
  for (const row of Object.values(previewFailures)) assert.deepEqual(row, { release: "bad", schema: 0 });
  assert.deepEqual(liveAfterBad, initialLive);
  assert.deepEqual([...badOperations].sort(), [...expected].sort());
  assert.deepEqual(changedPreviews, expected);
  const failedStates = await applications(name);
  assert.ok(names.every(ns => expected.includes(ns)
    ? failed(failedStates[ns], bad) : !touched(failedStates[ns], bad)));

  const undo = await git.revert();
  assert.deepEqual((await advance(undo, () => "blue", staged ? followers : [])).failed, []);
  // A follower already serving blue may compare equal after the revert
  // without needing a new operation. Every mutated preview must sync back.
  const reverted = await until(name + " revert", async () => {
    const rows = await applications(name);
    return names.every(ns => expected.includes(ns) ? ok(rows[ns], undo)
      : rows[ns]?.comparedRevision === undo && rows[ns].synced === "Synced"
        && rows[ns].health === "Healthy") && rows;
  });
  await verifyServing(names, "blue");
  await Promise.all(names.map(async ns => {
    assert.deepEqual(await contract(ns, "preview"), { release: "blue", schema: 1 });
  }));
  const green = await git.release("green");
  const greenWallStart = new Date(Date.now() - 1000).toISOString();
  const start = performance.now();
  const readsAtGreenStart = retriedReads;
  const appliesAtGreenStart = retriedApplies;
  const cohorts = traceTiming ? [] : undefined;
  assert.deepEqual((await advance(green, () => "green", [], cohorts)).failed, []);
  const promoted = await successful(green, "green");
  const finalHttpStart = performance.now();
  await verifyServing(names, "green");
  const finalHttpMs = time(finalHttpStart);
  const greenReadyMs = time(start);
  const retriedGreenReads = retriedReads - readsAtGreenStart;
  const retriedGreenApplies = retriedApplies - appliesAtGreenStart;
  const peakGreenConcurrent = peakConcurrent(promoted);
  if (staged) {
    assert.ok(peakGreenConcurrent <= cap, "normal rollout exceeded its configured width");
    assert.ok(followers.every(ns => Date.parse(promoted[ns].startedAt) >= Date.parse(promoted[canary].finishedAt)));
  }
  const phases = traceTiming ? await rolloutPhases({
    cohorts, kubectl, version: "green", totalMs: greenReadyMs, finalHttpMs,
  }) : undefined;
  const followup = matrix || (timing && round === 1)
    ? await followerFailure({ name, names, cap, git, advance, capture, green }) : undefined;
  let rollback;
  let successfulGreenOperations;
  if (timing) {
    // The mixed drill, when run, restores the green content before this revert.
    const revision = await git.revert(green);
    const started = performance.now();
    assert.deepEqual((await advance(revision, () => "blue")).failed, []);
    const reconciled = await successful(revision, "healthy release revert");
    await verifyServing(names, "blue");
    await Promise.all(names.map(async ns => {
      assert.deepEqual(await contract(ns, "preview"), { release: "blue", schema: 1 });
    }));
    rollback = { revision, elapsedMs: time(started), reconciled };
    const logs = await argocd("logs", "statefulset/argocd-application-controller", "--since-time=" + greenWallStart);
    const matching = logs.split("\n").filter(line => line.includes("Sync operation to " + green + " succeeded"))
      .map(line => JSON.parse(line)).filter(event => event.reason === "OperationCompleted");
    successfulGreenOperations = Object.fromEntries(names.map(ns => [ns, matching
      .filter(event => event.application === ns).map(event => event.time)]));
    assert.ok(Object.values(successfulGreenOperations).every(events =>
      nativeRollingSync ? events.length >= 1 : events.length === 1),
    "Expected one successful operation per approved SHA with the application driver");
  }
  if (splitTargets) await removeTrial(name, names);
  console.log(JSON.stringify({ mode, round, cap, position, badOperations: [...badOperations], changedPreviews,
    liveChangesDuringBad: 0, badObservations: observations, badObservationMs,
    revisions: { blue, bad, undo, green }, failedStates, previewFailures, reverted, promoted,
    peakGreenConcurrent, greenReadyMs, retriedGreenReads, retriedReads: retriedReads - readsBefore,
    retriedGreenApplies, retriedApplies: retriedApplies - appliesBefore,
    restartController, followup, phases, rollback, syncWaveDelay, syncDriver, traceTiming,
    successfulGreenOperations }));
}

assert.ok(process.env.KUBECONFIG, "Set dedicated KUBECONFIG");
assert.ok(["kind-snapflow-argo-fleet", "kind-snapflow-argo-lab"]
  .includes(await kubectl("config", "current-context")), "Requires an isolated GitOps lab context");
assert.ok(["baseline", "rolling", "matrix", "timing"].includes(mode));
assert.ok(["application", "rolling"].includes(syncDriver), "Unknown Argo CD sync driver");
assert.ok([1, 2, 3].includes(requestedCap));
assert.ok(!timing || requestedCap === 3, "Timing compares a fixed three-follower cohort");
assert.equal(rollingStrategy.rollingSync.steps[0].maxUpdate, 1, "The canary cap must stay at one");
assert.ok(!restartController || (mode === "rolling" && nativeRollingSync && rounds === 1),
  "Controller restart is a separate one-round rolling drill");
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 10);
assert.ok(Number.isInteger(fromCase) && fromCase > 0 && fromCase <= (matrix ? 3 * rounds : timing ? rounds : 1));
const syncWaveDelay = timing ? JSON.parse(await argocd("get", "statefulset", "argocd-application-controller", "-o", "json"))
  .spec.template.spec.containers[0].env?.find(entry => entry.name === "ARGOCD_SYNC_WAVE_DELAY")?.value ?? "default" : undefined;
const folder = await mkdtemp(join(tmpdir(), "snapflow-argo-fleet-"));
let daemon;
let failedRun = false;
try {
  const owner = process.getuid ? ["--user", process.getuid() + ":" + process.getgid()] : [];
  daemon = await run("docker", "run", "-d", "--network", "kind", "--label", "snapflow.lab=argo-fleet",
    ...owner, "--mount", "type=bind,source=" + folder + ",target=/git,readonly", "node:24",
    "git", "daemon", "--reuseaddr", "--export-all", "--base-path=/git", "--port=9418", "/git");
  const address = await run("docker", "inspect", "-f", "{{.NetworkSettings.Networks.kind.IPAddress}}", daemon);
  assert.match(address, /^\d+\.\d+\.\d+\.\d+$/);
  for (let round = timing ? fromCase : 1; round <= rounds; round++) {
    if (matrix) {
      for (let offset = 0; offset < 3; offset++) {
        if (3 * (round - 1) + offset + 1 < fromCase) continue;
        const cap = ((round - 1 + offset) % 3) + 1;
        await trial(folder, address, round, cap, offset + 1);
      }
    } else {
      await trial(folder, address, round, requestedCap);
    }
  }
} catch (error) {
  failedRun = true;
  if (daemon) console.error(await run("docker", "logs", "--tail", "20", daemon).catch(() => ""));
  console.error(await argocd("get", "applicationsets,applications", "-o", "wide").catch(() => ""));
  throw error;
} finally {
  try {
    if (daemon) await run("docker", "rm", "-f", daemon);
  } catch (error) {
    if (!failedRun) throw error;
    console.error("Git fixture cleanup also failed:", error.message);
  } finally {
    assert.equal(dirname(resolve(folder)), resolve(tmpdir()), "Refusing to remove anything outside the temp directory");
    await rm(folder, { recursive: true, force: true });
  }
}
