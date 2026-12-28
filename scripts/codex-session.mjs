import { spawnStage, stageResult } from './stage-process.mjs';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { execEventCollector, fingerprint, opaqueId, readNativeSession } from './codex-session-events.mjs';

const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
const defaultLogDir = join(codexHome, 'snapflow-session-audit');

function parse(args) {
  const [mode, ...rest] = args;
  const delimiter = rest.indexOf('--');
  const options = delimiter < 0 ? rest : rest.slice(0, delimiter);
  const flags = delimiter < 0 ? [] : rest.slice(delimiter + 1);
  const settings = { mode, flags, logDir: defaultLogDir };
  for (let i = 0; i < options.length; i++) {
    const name = options[i];
    if (name === '--capture-safe-prompt' && mode === 'run') settings.capture = true;
    else if (['--prompt-file', '--session-file', '--log-dir', '--timeout-ms', '--until-ms'].includes(name) &&
        options[i + 1] && !options[i + 1].startsWith('--')) {
      const value = options[++i];
      if (name === '--prompt-file') settings.promptFile = value;
      if (name === '--session-file') settings.sessionFile = value;
      if (name === '--log-dir') settings.logDir = value;
      if (name === '--timeout-ms') settings.timeoutMs = Number(value);
      if (name === '--until-ms') settings.untilMs = Number(value);
    } else throw new Error('Unknown or incomplete option');
  }
  if (mode === 'run' && settings.promptFile && !settings.sessionFile) {
    if (!flags.length) settings.flags = ['exec', '--json', '--color', 'never', '-'];
    if (!settings.flags.includes('exec') || !settings.flags.includes('--json') || settings.flags.at(-1) !== '-') {
      throw new Error('CLI flags must select exec, --json, and a trailing - to receive the prompt on stdin');
    }
    if (settings.timeoutMs !== undefined && (!Number.isSafeInteger(settings.timeoutMs) || settings.timeoutMs <= 0)) {
      throw new Error('Timeout must be a positive integer in milliseconds');
    }
    if (settings.untilMs !== undefined && (!Number.isSafeInteger(settings.untilMs) || settings.untilMs <= 0)) {
      throw new Error('Deadline must be a positive integer Unix timestamp in milliseconds');
    }
    return settings;
  }
  if (mode === 'import' && settings.sessionFile && !settings.promptFile && !settings.timeoutMs && settings.untilMs === undefined && !flags.length) return settings;
  throw new Error('Usage: codex-session.mjs run --prompt-file PATH [--log-dir PATH] [--capture-safe-prompt] [--timeout-ms MS] [--until-ms EPOCH_MS] [-- CLI_FLAGS] | import --session-file PATH [--log-dir PATH]');
}

function openLog(dir, mode) {
  const root = resolve(dir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const runDir = mkdtempSync(join(root, mode + '-'));
  const path = join(runDir, 'events.jsonl');
  const record = event => appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n',
    { encoding: 'utf8', mode: 0o600 });
  return { path, record };
}

function checkPromptBeforeCapture(prompt) {
  const credentials = Object.entries(process.env)
    .filter(([key, value]) => /(?:SECRET|TOKEN|(?:API|ACCESS|PRIVATE)_KEY|PASSWORD)/i.test(key) && value.length >= 12);
  if (credentials.some(([, value]) => prompt.includes(value)) ||
      /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|(?:sk-proj-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(prompt)) {
    throw new Error('Prompt appears to include a credential. Prompt capture was blocked');
  }
}

function findNativeSession(session) {
  if (!session) return null;
  for (const folder of ['sessions', 'archived_sessions']) {
    try {
      const root = join(codexHome, folder);
      const entry = readdirSync(root, { recursive: true, withFileTypes: true })
        .find(file => file.isFile() && file.name.endsWith('-' + session + '.jsonl'));
      if (entry) return join(entry.parentPath, entry.name);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error;
    }
  }
  return null;
}

async function run(settings) {
  const prompt = readFileSync(settings.promptFile, 'utf8').replace(/^\uFEFF/, '');
  if (!prompt.trim()) throw new Error('Prompt file is empty');
  if (settings.capture) checkPromptBeforeCapture(prompt);
  const log = openLog(settings.logDir, 'run');
  log.record({ event: 'prompt', ...fingerprint(prompt), ...(settings.capture && { text: prompt }) });
  const collector = execEventCollector(log.record);
  const started = performance.now();
  const { CODEX_SESSION_BINARY: binary, CODEX_SESSION_ENTRY: entry } = process.env;
  if (entry && !binary) throw new Error('CODEX_SESSION_ENTRY requires an explicit executable');
  const timeoutMs = settings.untilMs === undefined ? settings.timeoutMs
    : Math.min(settings.timeoutMs ?? 2147483647, settings.untilMs - Date.now());
  if (timeoutMs !== undefined && timeoutMs <= 0) {
    const summary = { event: 'run_summary', timedOut: true, cleanupFailed: false, notStarted: true };
    log.record(summary);
    console.log(JSON.stringify({ ...summary, log: log.path }));
    process.exitCode = 1;
    return;
  }
  const child = spawnStage(binary || 'codex', entry ? [entry, ...settings.flags] : settings.flags, {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let stderrBytes = 0;
  const remaining = settings.untilMs === undefined ? timeoutMs
    : Math.max(0, Math.min(timeoutMs, settings.untilMs - Date.now()));
  const closed = stageResult(child, remaining);
  child.stderr.on('data', chunk => { stderrBytes += chunk.length; });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => collector.line(line));
  const processResult = await closed;
  lines.close();
  const { timedOut, cleanupFailed, launchError } = processResult;

  const stream = collector.summary();
  const path = timedOut || cleanupFailed ? null : findNativeSession(stream.session);
  const native = path ? await readNativeSession(path) : null;
  const resumed = settings.flags.includes('resume') || settings.flags.includes('fork');
  const usage = native?.usage ?? (resumed ? null : stream.usage);
  const summary = {
    event: 'run_summary', ...processResult, wallMs: performance.now() - started, stderrBytes,
    session: stream.session, turnStatus: stream.turnStatus, invalidEventLines: stream.invalidLines,
    observedToolCalls: stream.toolCalls, commandExecutions: stream.commandExecutions,
    usage, usageSource: native?.usage ? 'codex_session' : usage ? 'exec_turn_completed' : 'unavailable',
    usageScope: native?.usage ? 'thread_cumulative' : usage ? 'single_exec_turn' : null,
  };
  log.record(summary);
  console.log(JSON.stringify({ ...summary, log: log.path }));
  if (processResult.status !== 0 || timedOut || cleanupFailed || launchError || stream.turnStatus !== 'completed') {
    process.exitCode = processResult.status || 1;
  }
}

async function captureHook() {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const id = opaqueId(input.session_id);
  if (!id || !['Stop', 'SessionEnd'].includes(input.hook_event_name) || input.stop_hook_active ||
      typeof input.transcript_path !== 'string' || !input.transcript_path.endsWith('-' + id + '.jsonl')) return;

  const source = realpathSync(input.transcript_path);
  const sessions = realpathSync(join(codexHome, 'sessions'));
  const rel = relative(sessions, source);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;

  const root = join(defaultLogDir, 'desktop');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const destination = join(root, id + '.jsonl');
  const temporary = join(root, id + '.' + randomUUID() + '.tmp');
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    let summary;
    try {
      const record = row => writeSync(fd, JSON.stringify(row) + '\n');
      summary = await readNativeSession(source, record);
      record({ event: 'session_summary', observedAt: new Date().toISOString(), hook: input.hook_event_name, ...summary });
    } finally {
      closeSync(fd);
    }
    if (summary.session === id) renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === 'hook') await captureHook();
  else {
    const settings = parse(args);
    if (settings.mode === 'run') await run(settings);
    else {
      const log = openLog(settings.logDir, 'import');
      const summary = { event: 'session_summary', ...await readNativeSession(settings.sessionFile, log.record) };
      log.record(summary);
      console.log(JSON.stringify({ ...summary, log: log.path }));
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
