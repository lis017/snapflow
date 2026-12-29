import { execFile, spawn } from 'node:child_process';

const windows = process.platform === 'win32';

export function spawnStage(command, args, options) {
  return spawn(command, args, { ...options, windowsHide: true, detached: !windows });
}

async function terminateTree(pid) {
  if (!windows) {
    try {
      process.kill(-pid, 'SIGKILL');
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
      if (!windows || (child.exitCode === null && child.signalCode === null)) {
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
    // A normal exit is meaningful only for a verifier that joins the child
    // processes it starts. Forced termination cannot rely on that contract.
    child.once('close', (status, signal) => {
      closed = { status, signal };
      if (status === null && !launchError) cleanupFailed = true;
      if (!terminating) finish();
    });
  });
}

export async function runStage(command, args, { forwardOutput = false, onStdout, ...options }, timeoutMs) {
  const child = spawnStage(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  if (onStdout) child.stdout.on('data', onStdout);
  if (forwardOutput) {
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
  } else {
    child.stdout.resume();
    child.stderr.resume();
  }
  return stageResult(child, timeoutMs);
}
