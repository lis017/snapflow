import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const cancellationGraceMs = 500;
const deadlineGraceMs = 150;

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, error => {
      if (error) child.kill('SIGKILL');
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') child.kill('SIGKILL');
    }
  }
}

function startServer(cwd, leaseEnv) {
  const env = Object.fromEntries(Object.entries({ ...process.env, ...leaseEnv }).filter(([key]) =>
    !/^(?:OPENAI_API_KEY$|AZURE_OPENAI_API_KEY$|AWS_|GITHUB_TOKEN$|GH_TOKEN$)/i.test(key)));
  const options = ['--disable', 'multi_agent_v2', '--disable', 'apps', '-c', 'web_search="disabled"'];
  if (process.platform === 'win32') options.push('-c', 'windows.sandbox="unelevated"');
  const binary = process.env.CODEX_SESSION_BINARY || 'codex';
  const args = ['app-server', ...options];
  const childEntry = fileURLToPath(new URL('./task-queue-child.mjs', import.meta.url));
  const command = leaseEnv ? [process.execPath, [childEntry, '--codex', binary, ...args]] : [binary, args];
  return spawn(...command, {
    cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    detached: process.platform !== 'win32',
  });
}

export async function runBudgetedTurn({
  cwd, prompt, phase, remainingTokens, timeoutMs, checkpoint, leaseEnv, launch = startServer,
}) {
  const child = launch(cwd, leaseEnv);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 0;
  let threadId;
  let turnId;
  let tokens = null;
  let finalMessage;
  let status;
  let stopReason;
  let stopTimer;
  let closed = false;
  let confirmedStopped = false;
  let storageError;
  const expiresAt = performance.now() + timeoutMs;

  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  const request = (method, params) => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('Codex App Server closed')); return; }
    const id = ++nextId;
    pending.set(id, { method, resolve, reject });
    send({ id, method, params });
  });
  function stop(reason) {
    if (stopReason || status) return;
    stopReason = reason;
    stopTimer = setTimeout(() => killTree(child), reason === 'time' ? deadlineGraceMs : cancellationGraceMs);
    if (threadId && turnId) request('turn/interrupt', { threadId, turnId }).catch(() => {});
  }
  const deadline = setTimeout(() => stop('time'), timeoutMs);
  const exited = new Promise(resolve => {
    child.on('error', () => stop('runtime'));
    child.stdin.on('error', () => stop('runtime'));
    child.once('close', () => {
      closed = true;
      clearTimeout(deadline);
      clearTimeout(stopTimer);
      for (const handler of pending.values()) handler.reject(new Error('Codex App Server closed'));
      pending.clear();
      resolve();
    });
  });

  function saveProgress() {
    try {
      checkpoint({ threadId, turnId, tokens });
    } catch (error) {
      storageError = error;
      stop('runtime');
    }
  }

  lines.on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { stop('runtime'); return; }
    if (event.method && event.id !== undefined) {
      stop('worker-approval');
      send({ id: event.id, error: { code: -32601, message: 'Approval must be handled outside the worker' } });
      return;
    }
    if (event.id !== undefined) {
      const handler = pending.get(event.id);
      if (handler) {
        pending.delete(event.id);
        if (event.error) handler.reject(new Error('Codex App Server rejected the request'));
        else {
          if (handler.method === 'turn/start' && !turnId) turnId = event.result?.turn?.id;
          handler.resolve(event.result);
        }
      }
      return;
    }
    const data = event.params;
    if (!data || data.threadId !== threadId || status) return;
    if (performance.now() >= expiresAt) stop('time');
    if (event.method === 'turn/started' && (!turnId || turnId === data.turn.id)) {
      turnId = data.turn.id;
      saveProgress();
    }
    if (event.method === 'thread/tokenUsage/updated' && data.turnId === turnId) {
      const total = data.tokenUsage?.total?.totalTokens;
      if (!Number.isSafeInteger(total) || total < (tokens ?? 0)) { stop('usage'); return; }
      tokens = total;
      if (tokens >= remainingTokens) stop('tokens');
      saveProgress();
    }
    if (event.method === 'item/completed' && data.turnId === turnId && data.item?.type === 'agentMessage') {
      if (data.item.phase !== 'commentary') finalMessage = data.item.text;
    }
    if (event.method === 'turn/completed' && data.turn?.id === turnId) {
      status = data.turn.status;
      confirmedStopped = true;
      clearTimeout(deadline);
      clearTimeout(stopTimer);
      stopTimer = setTimeout(() => killTree(child), cancellationGraceMs);
      child.stdin.end();
    }
  });

  try {
    await request('initialize', { clientInfo: { name: 'snapflow_task_queue', version: '1.0.0' } });
    if (!stopReason) {
      send({ method: 'initialized' });
      const { thread } = await request('thread/start', {
        cwd, approvalPolicy: 'never', sandbox: phase === 'review' ? 'read-only' : 'workspace-write',
      });
      threadId = thread.id;
      saveProgress();
    }
    if (!stopReason) {
      const sandboxPolicy = phase === 'review'
        ? { type: 'readOnly', networkAccess: false }
        : { type: 'workspaceWrite', networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
      await request('turn/start', { threadId, sandboxPolicy, input: [{ type: 'text', text: prompt }] });
      saveProgress();
    }
  } catch {
    stop('runtime');
  }
  await exited;
  if (storageError) throw storageError;
  return {
    tokens: confirmedStopped ? tokens : null,
    stopReason: stopReason ?? (status === 'completed' ? (tokens === null ? 'usage' : null) : 'runtime'),
    output: finalMessage,
    terminalStatus: status ?? 'process-exited',
  };
}
