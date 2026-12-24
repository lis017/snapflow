import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [sha, ...extra] = process.argv.slice(2);
const fullSha = /^[a-f0-9]{40}$/;
assert.ok(fullSha.test(sha) && !extra.length, 'Usage: node deploy/jenkins/release.mjs FULL_GIT_SHA');
assert.ok(process.env.STAGING_DB_PASSWORD, 'Set the staging database credential');

const imageRepository = 'snapflow-jenkins-staging';
const baseUrl = 'http://127.0.0.1:18089/';
const composeFile = fileURLToPath(new URL('./compose.yaml', import.meta.url));
const smokeScript = fileURLToPath(new URL('../../scripts/staging-release.mjs', import.meta.url));
const revisionLabel = '{{ index .Config.Labels "org.opencontainers.image.revision" }}';

function run(file, args, env = process.env, print = false) {
  return execFileSync(file, args, {
    env, encoding: 'utf8', windowsHide: true, timeout: 150_000,
    stdio: ['ignore', print ? 'inherit' : 'pipe', 'inherit'],
  })?.trim();
}

function compose(image, release, ...args) {
  return run('docker', ['compose', '--project-name', imageRepository, '-f', composeFile, ...args],
    { ...process.env, STAGING_IMAGE: image, STAGING_RELEASE: release });
}

async function startAndVerify(image, release, imageId) {
  compose(image, release, 'up', '-d', '--wait', '--wait-timeout', '100', 'db');
  compose(image, release, 'up', '-d', '--no-deps', '--pull', 'never', 'app');
  const container = compose(image, release, 'ps', '-q', 'app');
  assert.equal(run('docker', ['inspect', '--format', '{{.Image}}', container]), imageId);

  const deadline = performance.now() + 75_000;
  while (performance.now() < deadline) {
    const response = await fetch(baseUrl, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    await response?.body?.cancel();
    if (response?.ok) {
      run(process.execPath, [smokeScript, 'check', baseUrl, release], process.env, true);
      return;
    }
    await wait(1000);
  }
  throw new Error('Staging homepage did not become ready');
}

const candidateImage = imageRepository + ':' + sha;
const candidateId = run('docker', ['image', 'inspect', '--format', '{{.Id}}', candidateImage]);
assert.equal(run('docker', ['image', 'inspect', '--format', revisionLabel, candidateId]), sha);
const priorContainer = compose(candidateImage, sha, 'ps', '-q', 'app');
let prior;
if (priorContainer) {
  const id = run('docker', ['inspect', '--format', '{{.Image}}', priorContainer]);
  const release = run('docker', ['image', 'inspect', '--format', revisionLabel, id]);
  assert.match(release, fullSha, 'The existing staging container must have a revision label');
  prior = { id, release, image: imageRepository + ':rollback-' + id.slice('sha256:'.length) };
  run('docker', ['tag', id, prior.image]);
}

try {
  await startAndVerify(candidateImage, sha, candidateId);
  console.log(JSON.stringify({ event: 'deployed', sha, imageId: candidateId }));
} catch (releaseError) {
  try {
    if (prior) {
      await startAndVerify(prior.image, prior.release, prior.id);
      console.log(JSON.stringify({ event: 'restored', sha: prior.release, imageId: prior.id }));
    } else {
      compose(candidateImage, sha, 'stop', 'app');
    }
  } catch (rollbackError) {
    throw new AggregateError([releaseError, rollbackError], 'Staging rollout and recovery both failed');
  }
  throw releaseError;
}

