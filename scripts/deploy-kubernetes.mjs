import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const [namespace, image, release, planPath, ...extra] = process.argv.slice(2);
assert.match(namespace ?? '', /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, 'Invalid namespace');
assert.ok(image && release && !extra.length, 'Usage: deploy-kubernetes.mjs NAMESPACE IMAGE RELEASE [PLAN]');
const defaultPlan = new URL('../deploy/kubernetes/index-migration.json', import.meta.url);
const contents = await readFile(planPath ?? defaultPlan, 'utf8').catch(error => {
  if (!planPath && error.code === 'ENOENT') return null;
  throw error;
});
const plan = contents === null ? null : JSON.stringify(JSON.parse(contents));
if (contents !== null) assert.ok(plan !== 'null', 'Migration plan must not be null');

function kube(args, input) {
  return execFileSync('kubectl', ['--namespace', namespace, ...args], {
    encoding: 'utf8', input, timeout: 150000, windowsHide: true,
  }).trim();
}

const deployment = JSON.parse(kube(['get', 'deployment/snapflow', '-o', 'json']));
assert.ok(deployment.spec.template.spec.containers.some(container => container.name === 'app'));
if (plan) {
  const name = 'snapflow-index-' + randomUUID().slice(0, 8);
  const env = Object.entries({ DB_URL: 'url', DB_USERNAME: 'username', DB_PASSWORD: 'password' })
    .map(([name, key]) => ({
      name, valueFrom: { secretKeyRef: { name: 'snapflow-index-db', key } },
    }));
  const job = {
    apiVersion: 'batch/v1', kind: 'Job', metadata: { name },
    spec: {
      backoffLimit: 0, activeDeadlineSeconds: 145, ttlSecondsAfterFinished: 600,
      template: {
        spec: {
          automountServiceAccountToken: false, restartPolicy: 'Never',
          containers: [{ name: 'guard', image, args: ['--guarded-indexes', plan], env }],
        },
      },
    },
  };
  kube(['create', '-f', '-'], JSON.stringify(job));
  console.log(JSON.stringify({ event: 'migration_job_created', name }));
  let outcome;
  try {
    const deadline = performance.now() + 155000;
    do {
      const state = JSON.parse(kube(['get', 'job/' + name, '-o', 'json']));
      outcome = state.status?.conditions?.find(condition =>
        condition.status === 'True' && ['Complete', 'Failed'].includes(condition.type))?.type;
      if (outcome) break;
      await wait(750);
    } while (performance.now() < deadline);
  } finally {
    try {
      console.log(kube(['logs', 'job/' + name]));
    } catch {
      console.error('Migration job log unavailable');
    }
  }
  assert.equal(outcome, 'Complete', 'Index migration did not complete. Rollout blocked.');
}

const patch = { spec: { template: { spec: { containers: [
  { name: 'app', image, env: [{ name: 'RELEASE_ID', value: release }] },
] } } } };
kube(['patch', 'deployment/snapflow', '--patch', JSON.stringify(patch)]);
console.log(kube(['rollout', 'status', 'deployment/snapflow', '--timeout=120s']));
