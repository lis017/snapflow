export const image = "busybox:1.37";

function release(role, version, schema, wave) {
  const name = `release-${role}`;
  const labels = { "app.kubernetes.io/name": name };
  const metadata = { name, annotations: { "argocd.argoproj.io/sync-wave": String(wave) } };
  return [
    { apiVersion: "v1", kind: "Service", metadata,
      spec: { selector: labels, ports: [{ port: 80, targetPort: 8080 }] } },
    { apiVersion: "apps/v1", kind: "Deployment", metadata,
      spec: {
        replicas: 1,
        selector: { matchLabels: labels },
        strategy: { type: "RollingUpdate", rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } },
        template: { metadata: { labels }, spec: { automountServiceAccountToken: false, containers: [{
          name: "http", image,
          env: [{ name: "VERSION", value: version }, { name: "SCHEMA", value: String(schema) }],
          command: ["sh", "-ec", `mkdir /site
printf 'ready\\n' > /site/index.html
printf '{"release":"%s","schema":%s}\\n' "$VERSION" "$SCHEMA" > /site/contract
exec httpd -f -p 8080 -h /site`],
          readinessProbe: { httpGet: { path: "/", port: 8080 }, periodSeconds: 1 },
        }] } },
      } },
  ];
}

function smoke(version, trace) {
  const timing = trace ? `started=$(cut -d ' ' -f 1 /proc/uptime)
log_timing() {
  result=$?
  ended=$(cut -d ' ' -f 1 /proc/uptime)
  printf 'SNAPFLOW_HTTP_TIME %s %s %s\\n' "$started" "$ended" "$result"
}
trap log_timing EXIT
` : "";
  return {
    apiVersion: "batch/v1", kind: "Job",
    metadata: { name: "verify-preview", annotations: {
      "argocd.argoproj.io/hook": "Sync",
      "argocd.argoproj.io/hook-delete-policy": trace ? "BeforeHookCreation" : "BeforeHookCreation,HookSucceeded",
      "argocd.argoproj.io/sync-wave": "-1",
    } },
    spec: { backoffLimit: 0, activeDeadlineSeconds: 35, template: { spec: {
      automountServiceAccountToken: false, restartPolicy: "Never",
      containers: [{ name: "smoke", image, env: [{ name: "VERSION", value: version }],
        command: ["sh", "-ec", timing + `expected=$(printf '{"release":"%s","schema":1}' "$VERSION")
invalid=$(printf '{"release":"%s","schema":0}' "$VERSION")
for attempt in $(seq 1 10); do
  body=$(wget -q -T 2 -O - http://release-preview/contract) || body=
  [ "$body" != "$expected" ] || exit 0
  if [ "$body" = "$invalid" ]; then
    echo "Preview contract failed for $VERSION"
    exit 1
  fi
  sleep 1
done
echo "Expected preview revision $VERSION did not serve the API contract"
exit 1`],
      }],
    } } },
  };
}

export function workload(version, gated, { trace = false } = {}) {
  const schema = version === "bad" ? 0 : 1;
  const resources = [...release("preview", version, schema, -2), ...release("live", version, schema, 0)];
  if (gated) resources.push(smoke(version, trace));
  return resources;
}
