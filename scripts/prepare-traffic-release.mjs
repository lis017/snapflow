import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const namespace = process.env.RELEASE_LAB_NAMESPACE ?? "release-lab";
const helm = process.env.RELEASE_LAB_HELM ?? "helm";
const chart = "deploy/helm/snapflow";
function call(command, args, input) {
  const result = spawnSync(command, args, { input, encoding: "utf8", windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  assert.equal(result.status, 0, result.error?.message ?? `${command} ${args.join(" ")}`);
  return result.stdout;
}
const k = (...args) => call("kubectl", ["-n", namespace, ...args]);
assert.ok(process.env.KUBECONFIG, "Set the isolated kind kubeconfig");
assert.match(k("config", "current-context").trim(), /^kind-/);
const apply = (items) => call("kubectl", ["-n", namespace, "apply", "-f", "-"], items);
k("create", "namespace", namespace);
apply(JSON.stringify({
  apiVersion: "v1", kind: "Secret", metadata: { name: "mysql-credentials" },
  stringData: { password: randomUUID() },
}));
const mysql = readFileSync("deploy/kubernetes/workloads.yaml", "utf8").split(/^---\s*$/m)
  .filter((item) => /^  name: mysql\s*$/m.test(item)).join("\n---\n");
apply(mysql);
k("rollout", "status", "deployment/mysql", "--timeout=120s");
for (const [name, repository] of [["blue", "snapflow-release-blue"], ["green", "snapflow-release-green-fault"]]) {
  console.log(call(helm, ["upgrade", "--install", name, chart, "-n", namespace,
    "--set-string", `releaseId=${name}`, "--set-string", `image.repository=${repository}`, "--atomic", "--timeout", "120s"]));
}
k("expose", "deployment", "blue", "--name=snapflow-traffic", "--port=80", "--target-port=http");
