import { execFile, spawn } from 'node:child_process';

const windows = process.platform === 'win32';
const groupMarker = 'SNAPFLOW_STAGE_IN_PROCESS_GROUP';
const nested = !windows && process.env[groupMarker] === '1';

export function spawnStage(command, args, options) {
  const env = windows ? options.env : { ...(options.env ?? process.env), [groupMarker]: '1' };
  // Keep stages launched by a verifier inside the verifier's process group.
  return spawn(command, args, { ...options, env, windowsHide: true, detached: !windows && !nested });
}

async function terminateTree(pid) {
  if (!windows) {
    try {
      process.kill(nested ? pid : -pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  }
  return new Promise(resolve => {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true, timeout: 5000,
    }, error => resolve(!error));
  });
}

export function stageResult(child, timeoutMs) {
  return new Promise(resolve => {
    let launchError;
    let timedOut = false;
    let cleanupFailed = false;
    let terminationRequested = false;
    let terminating = false;
    let cleanupGrace;
    let closed;

    function finish() {
      clearTimeout(timer);
      clearTimeout(cleanupGrace);
      resolve({ ...closed, timedOut, cleanupFailed, terminationRequested, launchError });
    }

    const timer = timeoutMs === undefined ? undefined : setTimeout(async () => {
      timedOut = true;
      if (!child.pid) return;
      terminating = true;
      // A detached descendant may outlive its parent. Neither process-group
      // signaling nor taskkill can attest that all such descendants exited.
      cleanupFailed = true;
      if ((!windows && !nested) || (child.exitCode === null && child.signalCode === null)) {
        terminationRequested = await terminateTree(child.pid);
      }
      terminating = false;
      if (closed) {
        finish();
        return;
      }
      cleanupGrace = setTimeout(() => {
        cleanupFailed = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.stdin?.destroy();
        child.unref();
        closed = { status: null, signal: null };
        finish();
      }, 5000);
    }, timeoutMs);

    child.once('error', error => { launchError = error.code; });
    child.once('close', (status, signal) => {
      closed = { status, signal };
      if (!terminating) finish();
    });
  });
}

export async function runStage(command, args, { forwardOutput = false, ...options }, timeoutMs) {
  const child = spawnStage(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  if (forwardOutput) {
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
  } else {
    child.stdout.resume();
    child.stderr.resume();
  }
  return stageResult(child, timeoutMs);
}
