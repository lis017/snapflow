import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../staging-release.mjs', import.meta.url));
const sha = 'a'.repeat(40);

function runProbe(baseUrl, mode, expectedRelease) {
  const args = [cli, mode, baseUrl];
  if (expectedRelease) args.push(expectedRelease);
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { timeout: 15000 }, (error, stdout, stderr) => {
      try {
        resolve({ exitCode: error?.code ?? 0, evidence: JSON.parse((stdout || stderr).trim()) });
      } catch (parseError) {
        reject(error ?? parseError);
      }
    });
  });
}

test('public smoke distinguishes healthy, failed, and recovered releases', async t => {
  let fault;
  const server = createServer((request, response) => {
    switch (request.url) {
      case '/': {
        const marker = fault === 'missing marker' ? '' :
          '<meta name="snapflow-release" content="' + (fault === 'invalid marker' ? 'invalid' : sha) + '">';
        response.setHeader('Content-Type', 'text/html');
        response.end(marker + '<script src="/assets/release.js"></script>');
        break;
      }
      case '/assets/release.js':
        response.setHeader('Content-Type', fault === 'HTML bundle' ? 'text/html' : 'application/javascript');
        response.end(fault === 'HTML bundle' ? '<html>Fallback</html>' : 'export {};');
        break;
      case '/manifest.webmanifest':
        response.end(JSON.stringify({ start_url: fault === 'invalid start URL' ? '/login' : '/' }));
        break;
      case '/api/auth/me':
        response.statusCode = fault === 'anonymous session' ? 200 : 401;
        response.end();
        break;
      default:
        response.statusCode = 404;
        response.end();
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;

  for (const [scenario, reason] of [
    ['healthy'],
    ['HTML bundle', /entry must return JavaScript/],
    ['anonymous session', /expected HTTP 401, received 200/],
    ['invalid start URL', /manifest start_url must be/],
    ['missing marker', /Release marker must be a full Git commit SHA/],
    ['invalid marker', /Release marker must be a full Git commit SHA/],
    ['recovered'],
  ]) {
    await t.test(scenario, async () => {
      fault = scenario;
      const { exitCode, evidence } = await runProbe(base, 'monitor');
      assert.equal(exitCode, reason ? 1 : 0);
      assert.equal(evidence.status, reason ? 'fail' : 'pass');
      if (reason) {
        assert.match(evidence.reason, reason);
      } else {
        assert.equal(evidence.release, sha);
        assert.equal(evidence.checks, 4);
      }
    });
  }

  await t.test('deployment checks still require the specified release', async () => {
    const matching = await runProbe(base, 'check', sha);
    const unexpected = await runProbe(base, 'check', 'b'.repeat(40));
    assert.equal(matching.exitCode, 0);
    assert.equal(unexpected.exitCode, 1);
    assert.match(unexpected.evidence.reason, /Expected release/);
  });
});
