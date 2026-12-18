import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const ns = process.env.RELEASE_LAB_NAMESPACE ?? "release-lab";
const mode = process.argv[2] ?? "baseline";
const traffic = "snapflow-traffic";
const helm = process.env.RELEASE_LAB_HELM ?? 'helm';
const interval = 250;
const observation = 4000;

async function kubectl(...args) {
  const { stdout } = await run("kubectl", ["-n", ns, ...args], { timeout: 120_000, windowsHide: true });
  return stdout;
}

async function startProxy() {
  const proxy = spawn("kubectl", ["proxy", "--port=0", "--address=127.0.0.1"], {
    windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
  });
  let address;
  try {
    address = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("kubectl proxy startup timed out")), 10_000);
      proxy.once("error", (error) => { clearTimeout(timeout); reject(error); });
      proxy.stdout.on("data", (data) => {
        const found = String(data).match(/127\.0\.0\.1:\d+/);
        if (found) { clearTimeout(timeout); resolve("http://" + found[0]); }
      });
    });
  } catch (error) {
    proxy.kill();
    throw error;
  }
  return { proxy, address };
}

async function observe(address, service) {
  const url = `${address}/api/v1/namespaces/${ns}/services/${service}:80/proxy`;
  let release;
  let home;
  let asset;
  let manifest;
  try {
    const get = (path) => fetch(url + path, { signal: AbortSignal.timeout(2200), cache: "no-store" });
    const response = await get("/");
    home = response.status;
    const html = await response.text();
    release = html.match(/name="snapflow-release" content="([^"]+)"/)?.[1];
    const entry = html.match(/<script[^>]+src="[^"]*?(\/assets\/[A-Za-z0-9._-]+\.js)"/)?.[1];
    if (home !== 200 || !entry || !release) return { release, home, ok: false };
    const [script, pwa, account] = await Promise.all([get(entry), get("/manifest.webmanifest"), get("/api/auth/me")]);
    asset = script.status;
    manifest = pwa.status === 200 && (await pwa.json()).start_url === "/";
    const scriptBytes = (await script.arrayBuffer()).byteLength;
    const scriptType = script.headers.get("content-type") ?? "";
    await account.arrayBuffer();
    return { release, home, asset, manifest, entry,
      ok: asset === 200 && /javascript/i.test(scriptType) && scriptBytes > 0 && manifest && account.status === 401 };
  } catch {
    return { release, home, asset, manifest, ok: false };
  }
}

async function select(release) {
  await kubectl("patch", "service", traffic, "--type=merge", "-p",
    JSON.stringify({ spec: { selector: { "app.kubernetes.io/instance": release } } }));
}

async function waitFor(address, service, release, ok) {
  const start = performance.now();
  while (performance.now() - start < 20_000) {
    const result = await observe(address, service);
    if (result.release === release && result.ok === ok) return result;
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${service} to show ${release} (ok=${ok})`);
}

async function sample(address, operate) {
  let active = true;
  const samples = [];
  const start = performance.now();
  const probe = (async () => {
    while (active) {
      const began = performance.now();
      samples.push({ atMs: Math.round(began - start), ...await observe(address, traffic) });
      await delay(Math.max(0, interval - (performance.now() - began)));
    }
  })();
  try {
    const result = await operate();
    return { ...result, samples };
  } finally {
    active = false;
    await probe;
  }
}

async function assetExists(address, service, entry) {
  const response = await fetch(`${address}/api/v1/namespaces/${ns}/services/${service}:80/proxy${entry}`,
    { signal: AbortSignal.timeout(2000) });
  return response.status === 200 && /javascript/i.test(response.headers.get("content-type") ?? "")
    && (await response.arrayBuffer()).byteLength > 0;
}

function totals(result) {
  return { count: result.samples.length, bad: result.samples.filter(({ ok }) => !ok).length,
    revisions: [...new Set(result.samples.map(({ release }) => release))] };
}

assert.ok(process.env.KUBECONFIG, "Set the isolated kind kubeconfig");
assert.match((await kubectl("config", "current-context")).trim(), /^kind-/);
const { address, proxy } = await startProxy();
try {
  const previous = await waitFor(address, traffic, "blue", true);
  // Both paths see the very same unhealthy candidate pass homepage readiness.
  const candidate = await waitFor(address, "green", "green", false);
  assert.equal(candidate.home, 200);
  assert.equal(candidate.manifest, false);

  if (mode === "baseline") {
    const evidence = await sample(address, async () => {
      await select("green");
      await waitFor(address, traffic, "green", false);
      await delay(observation);
      const revert = performance.now();
      await select("blue");
      await waitFor(address, traffic, "blue", true);
      const rollbackMs = Math.round(performance.now() - revert);
      await delay(observation);
      return { mode, candidateHome: candidate.home, rollbackMs };
    });
    assert.ok(evidence.samples.some((item) => item.release === "green" && !item.ok));
    console.log(JSON.stringify({ ...evidence, ...totals(evidence) }));
  } else if (mode === "guarded") {
    const rejection = await sample(address, async () => {
      const checks = await observe(address, "green");
      assert.equal(checks.ok, false);
      await delay(observation);
      return { mode: "candidate-rejected", candidateHome: checks.home };
    });
    assert.ok(rejection.samples.length >= 10);
    assert.deepEqual(totals(rejection).revisions, ["blue"]);
    assert.equal(totals(rejection).bad, 0);
    console.log(JSON.stringify({ ...rejection, ...totals(rejection) }));

    await run(helm, ["upgrade", "green", "deploy/helm/snapflow", "-n", ns, "--reuse-values",
      "--set-string", "image.repository=snapflow-release-green", "--atomic", "--timeout", "120s"],
      { timeout: 130_000, windowsHide: true });
    const valid = await waitFor(address, "green", "green", true);
    assert.notEqual(previous.entry, valid.entry);
    assert.equal(await assetExists(address, "green", previous.entry), true);
    assert.equal(await assetExists(address, "blue", valid.entry), true);

    const promotion = await sample(address, async () => {
      // Preflight verifies the distinct candidate by its preview Service before changing live traffic.
      assert.equal((await observe(address, "green")).ok, true);
      await delay(observation);
      const start = performance.now();
      await select("green");
      await waitFor(address, traffic, "green", true);
      const promotionMs = Math.round(performance.now() - start);
      assert.equal(await assetExists(address, traffic, previous.entry), true);
      await delay(observation);
      return { mode: "valid-promotion", promotionMs, cachedOldBundle: true };
    });
    assert.equal(totals(promotion).bad, 0);
    assert.equal(totals(promotion).revisions.includes("green"), true);
    console.log(JSON.stringify({ ...promotion, ...totals(promotion) }));

    const incident = await sample(address, async () => {
      // Fault injected after a successful cutover. Homepage readiness stays unchanged.
      await kubectl("exec", "deployment/green", "--", "sh", "-ec",
        "sed 's|\"start_url\":[[:space:]]*\"/\"|\"start_url\": \"/fault\"|' /app/public/manifest.webmanifest > /app/public/manifest.lab; " +
        "mv /app/public/manifest.lab /app/public/manifest.webmanifest");
      const fault = performance.now();
      const observed = await waitFor(address, traffic, "green", false);
      assert.equal(observed.home, 200);
      const detectedMs = Math.round(performance.now() - fault);
      const revert = performance.now();
      await select("blue");
      await waitFor(address, traffic, "blue", true);
      const rollbackMs = Math.round(performance.now() - revert);
      assert.equal(await assetExists(address, traffic, valid.entry), true);
      await delay(observation);
      return { mode: "runtime-rollback", detectedMs, rollbackMs, cachedCandidateBundle: true };
    });
    assert.equal(incident.samples.at(-1).release, "blue");
    assert.equal(incident.samples.at(-1).ok, true);
    console.log(JSON.stringify({ ...incident, ...totals(incident) }));
  } else {
    throw new Error("Use baseline or guarded");
  }
} finally {
  if (mode === "baseline" || mode === "guarded") {
    await select("blue").catch((error) => console.error("Could not reset lab Service:", error.message));
  }
  proxy.kill();
  if (proxy.exitCode === null) await once(proxy, "exit");
}