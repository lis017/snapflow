import assert from "node:assert/strict";

function interval(start, end) {
  const elapsed = Date.parse(end) - Date.parse(start);
  assert.ok(Number.isFinite(elapsed) && elapsed >= 0, "Missing or inconsistent Kubernetes timestamp");
  return { start, end, ms: elapsed };
}

async function workloadPhases(kubectl, namespace, version) {
  const { items } = JSON.parse(await kubectl("-n", namespace, "get", "pods", "-o", "json"));
  const podFor = name => {
    const matches = items.filter(pod => !pod.metadata.deletionTimestamp
      && pod.metadata.name.startsWith(name + "-")
      && pod.spec.containers[0].env?.some(variable => variable.name === "VERSION" && variable.value === version));
    assert.equal(matches.length, 1, namespace + " " + name + " must have one Pod for " + version);
    return matches[0];
  };

  const podReady = name => {
    const pod = podFor(name);
    return { name: pod.metadata.name, ...interval(pod.metadata.creationTimestamp,
      pod.status.conditions.find(entry => entry.type === "Ready" && entry.status === "True")?.lastTransitionTime) };
  };
  const hook = podFor("verify-preview");
  const terminated = hook.status.containerStatuses[0]?.state.terminated;
  assert.equal(terminated?.exitCode, 0, "The approved smoke Job must have passed");
  const logs = await kubectl("-n", namespace, "logs", hook.metadata.name);
  const marker = logs.match(/^SNAPFLOW_HTTP_TIME (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) 0$/m);
  assert.ok(marker, "Missing successful preview HTTP timing marker");
  const hookHttpMs = Math.round((Number(marker[2]) - Number(marker[1])) * 1000);
  assert.ok(hookHttpMs >= 0);
  return {
    previewPod: podReady("release-preview"),
    hookPod: { name: hook.metadata.name,
      ...interval(hook.metadata.creationTimestamp, terminated.startedAt) },
    hookHttp: { startUptime: Number(marker[1]), endUptime: Number(marker[2]), ms: hookHttpMs },
    livePod: podReady("release-live"),
  };
}

export async function rolloutPhases({ cohorts, kubectl, version, totalMs, finalHttpMs }) {
  let podPreparationMs = 0;
  let httpMs = finalHttpMs;
  const measurements = [];
  assert.equal(cohorts.length, 2, "Expected a canary cohort and one follower cohort");
  for (const cohort of cohorts) {
    const slowest = Object.entries(cohort.operations)
      .sort(([left, a], [right, b]) => b.finishedAt.localeCompare(a.finishedAt) || left.localeCompare(right))[0];
    const workloads = {};
    for (const ns of Object.keys(cohort.operations)) {
      workloads[ns] = await workloadPhases(kubectl, ns, version);
    }
    const critical = workloads[slowest[0]];
    podPreparationMs += critical.previewPod.ms + critical.hookPod.ms + critical.livePod.ms;
    httpMs += critical.hookHttp.ms + cohort.liveHttpMs;
    measurements.push({ ...cohort, lastOperation: slowest[0], workloads });
  }
  const coordinationMs = totalMs - podPreparationMs - httpMs;
  assert.ok(coordinationMs >= 0, "Phase attribution exceeds observed wall time");
  return { totalMs, coordinationMs, podPreparationMs, httpMs, finalHttpMs, cohorts: measurements };
}
