import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, delimiter, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const usage = 'Usage: node scripts/worktree-preview.mjs <up|status|open|logs|down> [worktree]';
const controller = fileURLToPath(new URL('..', import.meta.url));
const config = fileURLToPath(new URL('../deploy/preview/compose.yaml', import.meta.url));

function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `${command} ${args[0]} failed (${result.status ?? result.signal})`);
  }
  return result.stdout?.trim();
}

function git(directory, ...args) {
  return run('git', ['-C', directory, ...args]);
}

function preview(target) {
  const root = realpathSync(git(resolve(target), 'rev-parse', '--show-toplevel'));
  const commonDir = realpathSync(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const controllerGit = realpathSync(git(controller, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (commonDir !== controllerGit) throw new Error('Select a worktree of this SnapFlow repository.');
  const slug = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
  const identity = process.platform === 'win32' ? root.toLowerCase() : root;
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 12);
  const id = `snapflow-preview-${slug || 'worktree'}-${hash}`;
  const revision = git(root, 'rev-parse', 'HEAD');
  const dirty = Boolean(git(root, 'status', '--porcelain'));
  const release = dirty ? `${revision}-working-tree` : revision;
  const profile = join(commonDir, 'snapflow-previews', id, 'browser');

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^COMPOSE_/i.test(key)));
  Object.assign(env, {
    COMPOSE_DISABLE_ENV_FILE: '1',
    SNAPFLOW_PREVIEW_ID: id,
    SNAPFLOW_PREVIEW_RELEASE: release,
  });

  const contextOptions = { env, cwd: root };
  const context = env.DOCKER_CONTEXT || (env.DOCKER_HOST ? null : run('docker', ['context', 'show'], contextOptions));
  const host = context
    ? run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}', '--', context], contextOptions)
    : env.DOCKER_HOST;
  if (!host.startsWith('unix:///') && !host.toLowerCase().startsWith('npipe:////./pipe/')) {
    throw new Error('Select a local Docker context using a Unix socket or Windows named pipe.');
  }

  function compose(args, visible = false) {
    return run('docker', ['compose', '--project-directory', root, '-f', config, '-p', id, ...args], {
      env,
      cwd: root,
      stdio: visible ? 'inherit' : 'pipe',
    });
  }

  return { id, root, release, profile, compose };
}

function endpoints(candidate) {
  if (!candidate.compose(['ps', '--status', 'running', '-q', 'app'])) return null;
  const app = candidate.compose(['port', 'app', '8080']);
  const metrics = candidate.compose(['port', 'app', '9091']);
  if (![app, metrics].every(address => /^127[.]0[.]0[.]1:[1-9][0-9]*$/.test(address))) {
    throw new Error('Docker did not publish the preview ports on IPv4 loopback.');
  }
  return { app: `http://${app}/`, metrics: `http://${metrics}/actuator/prometheus` };
}

async function ready(candidate, urls) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const app = await fetch(urls.app, { signal: AbortSignal.timeout(2000) });
      if (app.ok && (await app.text()).includes(`name="snapflow-release" content="${candidate.release}"`)) {
        const metrics = await fetch(urls.metrics, { signal: AbortSignal.timeout(2000) });
        if (metrics.ok && (await metrics.text()).includes(`preview="${candidate.id}"`)) return;
      }
    } catch (error) {
      if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
    }
    await delay(1000);
  }
  throw new Error('App or metrics did not become ready. Run the logs command for this worktree.');
}

async function openBrowser(profile, url) {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const windows = roots.flatMap(root => [
    join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ]);
  const mac = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  const onPath = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const linux = onPath.flatMap(directory => ['chromium', 'chromium-browser', 'google-chrome', 'microsoft-edge']
    .map(executable => join(directory, executable)));
  const discovered = process.platform === 'win32' ? windows : process.platform === 'darwin' ? mac : linux;
  const browser = process.env.SNAPFLOW_PREVIEW_BROWSER ?? discovered.find(existsSync);
  if (!browser) throw new Error('Install Edge, Chrome, or Chromium, or set SNAPFLOW_PREVIEW_BROWSER.');
  const child = spawn(browser, [`--user-data-dir=${profile}`, '--no-first-run', '--new-window', url], {
    detached: true,
    stdio: 'ignore',
  });
  await new Promise((success, failure) => {
    child.once('spawn', success);
    child.once('error', failure);
  });
  child.unref();
}

async function main([command, target = process.cwd(), ...extra]) {
  if (command === '--help' && !extra.length) {
    console.log(usage);
    return;
  }
  if (!['up', 'status', 'open', 'logs', 'down'].includes(command) || extra.length) throw new Error(usage);
  const candidate = preview(target);
  const { compose, ...info } = candidate;

  if (command === 'down') {
    compose(['down'], true);
    return;
  }
  if (command === 'logs') {
    console.log(candidate.id);
    compose(['logs', '--timestamps', '--tail', '200', '--follow', 'app'], true);
    return;
  }
  if (command === 'up') {
    compose(['up', '-d', '--build', '--wait', '--wait-timeout', '180'], true);
  }
  const urls = endpoints(candidate);
  if ((command === 'open' || command === 'up') && !urls) {
    throw new Error('Preview is stopped. Run up first.');
  }
  if (command === 'up') await ready(candidate, urls);
  const runningInfo = { ...info, ...urls, running: Boolean(urls) };
  if (urls && command !== 'up') runningInfo.release = compose(['exec', '-T', 'app', 'printenv', 'RELEASE_ID']);
  if (!urls) delete runningInfo.release;
  console.log(JSON.stringify(runningInfo, null, 2));
  if (command === 'open') await openBrowser(candidate.profile, urls.app);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
