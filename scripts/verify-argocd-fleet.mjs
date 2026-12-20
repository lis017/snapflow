import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { workload } from "../deploy/gitops/workload.mjs";

const exec = promisify(execFile);
const [mode = "baseline"] = process.argv.slice(2);
const rounds = Number(process.env.ARGO_FLEET_ROUNDS ?? 3);
const settleMs = 12_000;
const slots = ["canary", "east", "west", "central"];
const server = "https://kubernetes.default.svc";
const run = async (exe, ...args) => (await exec(exe, args, {
  windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024,
})).stdout.trim();
const kubectl = (...args) => run("kubectl", ...args);
const argocd = (...args) => kubectl("-n", "argocd", ...args);
const time = start => Math.round(performance.now() - start);

function apply(...items) {
  const result = spawnSync("kubectl", ["-n", "argocd", "apply", "-f", "-"], {
    input: JSON.stringify({ apiVersion: "v1", kind: "List", items }),
    encoding: "utf8", windowsHide: true, timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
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
  const publish = async () => {
    await git("push", "-q", "origin", "HEAD:refs/heads/main");
    return git("rev-parse", "HEAD");
  };
  return {
    url: "git://" + address + ":9418/" + name + ".git",
    async release(version) {
      for (const resource of workload(version, true)) {
        await writeFile(join(work, resource.kind + "-" + resource.metadata.name + ".json"),
          JSON.stringify(resource));
      }
      await git("add", ".");
      await git("commit", "-qm", "Release " + version);
      return publish();
    },
    async revert() {
      await git("revert", "--no-edit", "HEAD");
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

function fixture(name, url, revision) {
  return { apiVersion: "argoproj.io/v1alpha1", kind: "ApplicationSet",
    metadata: { name },
    spec: {
      goTemplate: true,
      goTemplateOptions: ["missingkey=error"],
      generators: [{ list: { elements: slots.map(slot => ({
        name: name + "-" + slot, stage: slot === "canary" ? "canary" : "followers",
      })) } }],
      strategy: { type: "AllAtOnce" },
      template: {
        metadata: { name: "{{.name}}", labels: { "snapflow-lab": name, "release-stage": "{{.stage}}" } },
        spec: { project: name, source: { repoURL: url, path: ".", targetRevision: revision },
          destination: { server, namespace: "{{.name}}" },
          syncPolicy: { retry: { limit: 0 }, automated: { prune: false, selfHeal: false } },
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
      requested: operation.operation?.sync?.revision, phase: operation.phase,
      startedAt: operation.startedAt, finishedAt: operation.finishedAt,
      health: status.health?.status, synced: status.sync?.status,
    }];
  }));
}

const ok = (row, sha) => row?.revision === sha && row.phase === "Succeeded"
  && row.health === "Healthy" && row.synced === "Synced";
const failed = (row, sha) => row?.revision === sha && ["Failed", "Error"].includes(row.phase);
const touched = (row, sha) => row?.revision === sha || row?.requested === sha;

async function verifyServing(names, version) {
  await Promise.all(names.map(async ns => assert.deepEqual(await contract(ns), { release: version, schema: 1 })));
}

async function trial(folder, address, round) {
  const name = "fleet-" + mode + "-" + round;
  const names = slots.map(slot => name + "-" + slot);
  await Promise.all(names.map(ns => kubectl("create", "namespace", ns)));
  const git = await makeRepo(folder, address, name);
  const blue = await git.release("blue");
  apply(project(name, git.url, names), fixture(name, git.url, blue));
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
  apply(fixture(name, git.url, bad));
  await until(name + " failures", async () =>
    Object.values(await applications(name)).filter(row => failed(row, bad)).length === names.length);
  const badOperations = new Set();
  const observed = performance.now();
  let observations = 0;
  do {
    const rows = await applications(name);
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
  assert.equal(badOperations.size, names.length);
  assert.equal(changedPreviews.length, names.length);
  const failedStates = await applications(name);

  const undo = await git.revert();
  apply(fixture(name, git.url, undo));
  const reverted = await successful(undo, "revert");
  await verifyServing(names, "blue");
  const green = await git.release("green");
  const start = performance.now();
  apply(fixture(name, git.url, green));
  const promoted = await successful(green, "green");
  await verifyServing(names, "green");
  console.log(JSON.stringify({ mode, round, badOperations: [...badOperations], changedPreviews,
    liveChangesDuringBad: 0, badObservations: observations, badObservationMs,
    revisions: { blue, bad, undo, green }, failedStates, previewFailures, reverted, promoted,
    greenReadyMs: time(start) }));
}

assert.ok(process.env.KUBECONFIG, "Set dedicated KUBECONFIG");
assert.equal(await kubectl("config", "current-context"), "kind-snapflow-argo-fleet");
assert.equal(mode, "baseline");
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 10);
const folder = await mkdtemp(join(tmpdir(), "snapflow-argo-fleet-"));
let daemon;
try {
  const owner = process.getuid ? ["--user", process.getuid() + ":" + process.getgid()] : [];
  daemon = await run("docker", "run", "--rm", "-d", "--network", "kind", "--label", "snapflow.lab=argo-fleet",
    ...owner, "--mount", "type=bind,source=" + folder + ",target=/git,readonly", "node:24",
    "git", "daemon", "--reuseaddr", "--export-all", "--base-path=/git", "--port=9418", "/git");
  const address = await run("docker", "inspect", "-f", "{{.NetworkSettings.Networks.kind.IPAddress}}", daemon);
  assert.match(address, /^\d+\.\d+\.\d+\.\d+$/);
  for (let round = 1; round <= rounds; round++) await trial(folder, address, round);
} catch (error) {
  console.error(await argocd("get", "applicationsets,applications", "-o", "wide").catch(() => ""));
  throw error;
} finally {
  if (daemon) await run("docker", "stop", daemon);
  await rm(folder, { recursive: true, force: true });
}
