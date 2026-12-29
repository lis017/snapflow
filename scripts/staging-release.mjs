import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));

async function probe(base, homeHtml) {
  const requestId = new URL(base).protocol === 'https:' ? crypto.randomUUID() : null;
  const timeoutMs = requestId ? 15000 : 4000;
  async function get(path, status = 200, range) {
    const url = new URL(path, base);
    if (requestId) url.searchParams.set('smoke', requestId);
    let response;
    try {
      response = await fetch(url, {
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs),
        headers: {
          ...(requestId ? { Connection: 'close' } : {}),
          ...(range ? { Range: range } : {}),
        },
      });
    } catch (error) {
      throw new Error(path + ' failed: ' + error.message, { cause: error });
    }
    if (response.status !== status && !(range && response.status === 206)) {
      await response.body?.cancel();
      throw new Error(path + ' expected HTTP ' + status + ', received ' + response.status);
    }
    return response;
  }
  const html = homeHtml ?? await (await get('/')).text();
  const release = html.match(/name="snapflow-release" content="([^"]+)"/)?.[1];
  const entry = html.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(entry, 'built JavaScript entry is missing from index');
  const manifest = await (await get('/manifest.webmanifest')).json();
  if (manifest.start_url !== '/') throw new Error('manifest start_url must be /');
  const script = await get(entry, 200, requestId ? 'bytes=0-1023' : undefined);
  assert.match(script.headers.get('content-type') ?? '', /^(?:text|application)\/javascript(?:;|$)/i,
    'entry must return JavaScript');
  if (requestId && script.body) {
    const reader = script.body.getReader();
    try {
      const chunk = await reader.read();
      assert.ok(chunk.value?.byteLength, 'entry must not be empty');
    } finally {
      await reader.cancel();
    }
  } else {
    assert.ok((await script.arrayBuffer()).byteLength > 0, 'entry must not be empty');
  }
  await (await get('/api/auth/me', 401)).arrayBuffer();
  return { release, entry, checks: 4 };
}

async function homeStatus(base) {
  const response = await fetch(base, {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4000),
  });
  await response.arrayBuffer();
  return response.status;
}

function elapsedSeconds(started) {
  return Number(((performance.now() - started) / 1000).toFixed(2));
}

async function compareDeployments(directory, deploy, base) {
  const repetitions = 3;
  const intervalMs = 1000;
  const sampleCount = 3;
  const staticDir = join(directory, 'candidate', 'static');
  console.log(JSON.stringify({ phase: 'comparison', repetitions, intervalMs, sampleCount }));

  for (const fault of ['missing-entry', 'invalid-start-url']) {
    for (let repetition = 1; repetition <= repetitions; repetition++) {
      const candidate = await deploy('candidate');
      assert.equal(await homeStatus(base), 200);
      const missingEntry = fault === 'missing-entry';
      const path = join(staticDir, missingEntry ? candidate.entry.slice(1) : 'manifest.webmanifest');
      const original = await readFile(path);
      const heldPath = path + '.fault';
      if (missingEntry) {
        await rename(path, heldPath);
      } else {
        const manifest = JSON.parse(original);
        await writeFile(path, JSON.stringify({ ...manifest, start_url: '/fault' }));
      }
      const injectedAt = performance.now();

      try {
        const samples = [];
        for (let i = 1; i <= sampleCount; i++) {
          await wait(Math.max(0, injectedAt + i * intervalMs - performance.now()));
          const [status, failure] = await Promise.all([
            homeStatus(base),
            probe(base).then(() => undefined, (error) => ({
              seconds: elapsedSeconds(injectedAt), reason: error.message,
            })),
          ]);
          const expected = missingEntry
            ? candidate.entry + ' expected HTTP 200, received 404'
            : 'manifest start_url must be /';
          assert.equal(failure?.reason, expected);
          samples.push({ homeStatus: status, ...failure });
        }
        const rollbackAt = performance.now();
        const recovered = await deploy('previous');
        console.log(JSON.stringify({ phase: 'incident', fault, repetition, controlChecks: candidate.checks,
          samples, baselineDetected: samples.some((sample) => sample.homeStatus !== 200),
          detectionSeconds: samples[0].seconds, rollbackSeconds: elapsedSeconds(rollbackAt),
          recoveredRelease: recovered.release, recoveryChecks: recovered.checks }));
      } finally {
        if (missingEntry) await rename(heldPath, path);
        else await writeFile(path, original);
      }
    }
  }
}

async function compareKubernetes(base, registry, namespace) {
  const kube = (...args) => execFileSync('kubectl', ['-n', namespace, ...args], {
    encoding: 'utf8', timeout: 150000, windowsHide: true,
  });
  const deployment = () => JSON.parse(kube('get', 'deployment/snapflow', '-o', 'json'));
  const rollout = () => kube('rollout', 'status', 'deployment/snapflow', '--timeout=120s');
  const initial = deployment().spec.template.spec.containers.find(({ name }) => name === 'app');
  const baselineId = initial.env.find(({ name }) => name === 'RELEASE_ID').value;
  assert.equal((await probe(base)).release, baselineId);
  const sampleCount = 3;
  const intervalMs = 1000;
  const repetitions = 3;
  console.log(JSON.stringify({ phase: 'k8s-comparison', intervalMs, sampleCount, repetitions, baselineId }));

  for (const fault of ['missing-entry', 'invalid-start-url']) {
    for (let repetition = 1; repetition <= repetitions; repetition++) {
      const previousRevision = deployment().metadata.annotations['deployment.kubernetes.io/revision'];
      const patch = { spec: { template: { spec: { containers: [{
        name: 'app', image: registry + ':' + fault, env: [{ name: 'RELEASE_ID', value: fault }],
      }] } } } };
      const samples = [];
      const invalidSamples = [];
      let rolloutSeconds;
      try {
        const rolloutAt = performance.now();
        kube('patch', 'deployment/snapflow', '--patch', JSON.stringify(patch));
        rollout();
        rolloutSeconds = elapsedSeconds(rolloutAt);
        const observationAt = performance.now();
        for (let i = 0; i < sampleCount; i++) {
          await wait(Math.max(0, observationAt + i * intervalMs - performance.now()));
          for (let attempt = 1; attempt <= 4; attempt++) {
            let failure;
            let homeStatus;
            try {
              const homeUrl = new URL('/', base);
              homeUrl.searchParams.set('smoke', crypto.randomUUID());
              const response = await fetch(homeUrl, {
                cache: 'no-store', signal: AbortSignal.timeout(15000), headers: { Connection: 'close' },
              });
              const html = await response.text();
              homeStatus = response.status;
              if (response.status !== 200 || !html.includes('name="snapflow-release" content="' + fault + '"')) {
                throw new Error('Public homepage did not reach candidate (HTTP ' + response.status + ')');
              }
              failure = await probe(base, html).then(() => '', (error) => error.message);
              if (/fetch failed|aborted due to timeout|received 50[234]$/.test(failure)) throw new Error(failure);
            } catch (error) {
              invalidSamples.push({ sample: i + 1, attempt, reason: error.message });
              if (attempt === 4) throw error;
              await wait(1000);
              continue;
            }
            assert.match(failure, fault === 'missing-entry'
              ? /\/assets\/.* expected HTTP 200, received 404/
              : /^manifest start_url must be \/$/);
            samples.push({ homeStatus, seconds: elapsedSeconds(observationAt), reason: failure });
            break;
          }
        }
      } finally {
        const rollbackAt = performance.now();
        kube('rollout', 'undo', 'deployment/snapflow', '--to-revision=' + previousRevision);
        rollout();
        let recovered;
        let lastError;
        for (let attempt = 0; attempt < 10; attempt++) {
          try {
            recovered = await probe(base);
            assert.equal(recovered.release, baselineId);
            lastError = undefined;
            break;
          } catch (error) {
            lastError = error;
            await wait(1000);
          }
        }
        if (lastError) throw lastError;
        console.log(JSON.stringify({ phase: 'k8s-incident', fault, repetition, samples, invalidSamples, rolloutSeconds,
          baselineDetected: samples.some((sample) => sample.homeStatus !== 200),
          rollbackSeconds: elapsedSeconds(rollbackAt), recoveredRelease: recovered.release,
          recoveryChecks: recovered.checks }));
      }
    }
  }
}

const [mode, target, expectedRelease, ...extraArgs] = process.argv.slice(2);
if (mode === 'k8s-compare' && target && expectedRelease && extraArgs.length === 1) {
  const url = new URL(target);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Use a public HTTPS URL.');
  await compareKubernetes(url, expectedRelease, extraArgs[0]);
} else if (['check', 'watch', 'monitor'].includes(mode) && target && !extraArgs.length &&
           (mode !== 'monitor' || !expectedRelease)) {
  const url = new URL(target);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP(S) base URL.');
  const retryNetwork = mode === 'check' && process.env.SMOKE_RETRY_NETWORK === 'true';
  while (true) {
    const started = performance.now();
    const networkErrors = [];
    while (true) {
      try {
        const result = await probe(url);
          if (mode === 'monitor' && !/^[a-f0-9]{40}$/.test(result.release ?? '')) {
            throw new Error('Release marker must be a full Git commit SHA');
          }
        if (expectedRelease && result.release !== expectedRelease) {
          throw new Error('Expected release ' + expectedRelease + ', received ' + (result.release ?? 'none'));
        }
        console.log(JSON.stringify({ at: new Date().toISOString(), status: 'pass', ...result,
          seconds: elapsedSeconds(started), ...(retryNetwork && { networkErrors }) }));
        break;
      } catch (error) {
        const cause = error.cause?.cause ?? error.cause ?? error;
        const transport = cause.name === 'TimeoutError' || /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))$/.test(cause.code ?? '');
        if (retryNetwork && transport && networkErrors.length < 2) {
          networkErrors.push({ reason: error.message, code: cause.code ?? cause.name });
          await wait(networkErrors.length * 1000);
          continue;
        }
        console.error(JSON.stringify({ at: new Date().toISOString(), status: 'fail', reason: error.message,
          seconds: elapsedSeconds(started), ...(retryNetwork && { networkErrors }) }));
        process.exitCode = 1;
        break;
      }
    }
    if (mode !== 'watch' || process.exitCode) break;
    await wait(5000);
  }
} else if (['drill', 'compare'].includes(mode) && !target) {
  if (!process.env.DB_URL?.startsWith('jdbc:mysql://127.0.0.1:')) throw new Error('Use an isolated local MySQL database.');
  const directory = await mkdtemp(join(tmpdir(), 'snapflow-staging-'));
  const java = process.env.JAVA_HOME
    ? join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
    : 'java';
  if (process.platform === 'win32' && !process.env.JAVA_HOME) throw new Error('Set JAVA_HOME to JDK 21.');
  const jar = join(directory, 'app.jar');
  await cp(join(root, 'backend/target/backend-0.1.0-SNAPSHOT.jar'), jar);
  for (const version of ['previous', 'candidate']) {
    const release = join(directory, version, 'static');
    await cp(join(root, 'frontend/dist'), release, { recursive: true });
    const index = join(release, 'index.html');
    const html = await readFile(index, 'utf8');
    await writeFile(index, html.replace('</head>', '<meta name="snapflow-release" content="' + version + '"></head>'));
  }

  let app;
  let port = 0;
  async function stop() {
    if (!app || app.exitCode !== null || app.signalCode !== null) return;
    const closed = once(app, 'exit');
    app.kill();
    await closed;
  }

  async function deploy(version) {
    await stop();
    app = spawn(java, ['-jar', jar, '--server.address=127.0.0.1', '--server.port=' + port,
      '--spring.web.resources.static-locations=file:static/', '--app.reminders.scheduler-enabled=false',
      '--server.servlet.session.cookie.secure=false'], {
      cwd: join(directory, version), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    port = await new Promise((resolve, reject) => {
      let output = '';
      const timeout = setTimeout(() => reject(new Error('Timed out starting ' + version)), 20000);
      const fail = (error) => { clearTimeout(timeout); reject(error); };
      app.once('error', fail);
      app.once('exit', (code) => fail(new Error(version + ' stopped during startup (' + code + ')')));
      app.stderr.resume();
      app.stdout.on('data', (chunk) => {
        output = (output + chunk).slice(-6000);
        const match = output.match(/Tomcat started on port (\d+)/);
        if (match) { clearTimeout(timeout); resolve(Number(match[1])); }
      });
    });
    const result = await probe('http://127.0.0.1:' + port);
    assert.equal(result.release, version);
    console.log(JSON.stringify({ phase: 'deployed', ...result }));
    return result;
  }

  try {
    await deploy('previous');
    if (mode === 'compare') {
      await compareDeployments(directory, deploy, 'http://127.0.0.1:' + port);
    } else {
      const candidate = await deploy('candidate');
      const base = 'http://127.0.0.1:' + port;
      for (let sample = 1; sample <= 3; sample++) {
        await wait(1000);
        const result = await probe(base);
        console.log(JSON.stringify({ phase: 'running-probe', sample, ...result }));
      }
      const asset = join(directory, 'candidate', 'static', candidate.entry.slice(1));
      await rename(asset, asset + '.fault');
      const injectedAt = performance.now();
      let failure;
      try {
        await wait(1000);
        await probe(base);
      } catch (error) {
        failure = error.message;
      }
      assert.ok(failure?.includes(candidate.entry) && failure.includes('404'), 'probe must detect the seeded asset failure');
      const rollbackAt = performance.now();
      console.log(JSON.stringify({ phase: 'detected', seconds: elapsedSeconds(injectedAt), failure }));
      await deploy('previous');
      console.log(JSON.stringify({ phase: 'recovered', seconds: elapsedSeconds(rollbackAt), checks: 4 }));
    }
  } finally {
    await stop();
  }
} else {
  console.error('Usage: node scripts/staging-release.mjs drill | compare | (check|watch) BASE_URL [EXPECTED_RELEASE] | monitor BASE_URL');
  console.error('       node scripts/staging-release.mjs k8s-compare HTTPS_URL IMAGE_REPOSITORY NAMESPACE');
  process.exitCode = 2;
}
