import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

export function fingerprint(text) {
  return {
    bytes: Buffer.byteLength(text),
    sha256: createHash('sha256').update(text).digest('hex'),
  };
}

export function usageRecord(usage) {
  const count = name => Number.isSafeInteger(usage?.[name]) && usage[name] >= 0 ? usage[name] : null;
  const input = count('input_tokens');
  const output = count('output_tokens');
  if (input === null || output === null) return null;
  // The provider includes cached input in input and reasoning in output.
  return {
    input,
    cachedInput: count('cached_input_tokens'),
    cacheWriteInput: count('cache_write_input_tokens'),
    output,
    reasoningOutput: count('reasoning_output_tokens'),
    total: input + output,
  };
}

function safeName(value) {
  return typeof value === 'string' && /^[\w:./-]{1,96}$/.test(value) ? value : undefined;
}

export const opaqueId = value =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : undefined;

export async function readNativeSession(path, record = () => {}) {
  const lines = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
  const calls = new Map();
  const turn = new Map();
  const promptsWithMessages = new Set();
  let session;
  let model;
  let currentTurn;
  let latestUsage;
  let firstStart;
  let lastEnd;
  let invalidLines = 0;
  let completedTurns = 0;
  let abortedTurns = 0;
  let activeTurnMs = 0;
  let promptCount = 0;
  let promptFallback = [];
  const prompt = (text, at) => {
    promptCount++;
    record({ event: 'prompt', at, ...fingerprint(text) });
  };
  function flushPrompts() {
    if (!promptsWithMessages.has(currentTurn)) {
      for (const [text, at] of promptFallback) prompt(text, at);
    }
    promptFallback = [];
  }

  for await (const line of lines) {
    if (!line.trim()) continue;
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      invalidLines++;
      continue;
    }
    const { type, payload: p, timestamp: at } = item ?? {};
    if (!p || typeof p !== 'object') continue;
    if (type === 'session_meta') session = opaqueId(p.id);
    if (type === 'turn_context') model = safeName(p.model) ?? model;
    if (type === 'event_msg') {
      if (p.type === 'task_started') {
        flushPrompts();
        currentTurn = p.turn_id ?? String(at);
        turn.set(currentTurn, at);
        firstStart ??= at;
      }
      if (p.type === 'task_complete' || p.type === 'turn_aborted') {
        if (p.type === 'task_complete') completedTurns++;
        else abortedTurns++;
        lastEnd = at ?? lastEnd;
        const key = p.turn_id ?? currentTurn;
        const elapsed = Date.parse(at) - Date.parse(turn.get(key));
        if (elapsed >= 0) activeTurnMs += elapsed;
        turn.delete(key);
      }
      if (p.type === 'user_message' && typeof p.message === 'string') {
        promptsWithMessages.add(currentTurn);
        prompt(p.message, at);
      }
      if (p.type === 'token_count') {
        const usage = usageRecord(p.info?.total_token_usage);
        if (usage) {
          latestUsage = usage;
          record({ event: 'usage_snapshot', at, usage });
        }
      }
      continue;
    }
    if (type !== 'response_item') continue;
    if (p.type === 'message' && p.role === 'user' && Array.isArray(p.content)) {
      const text = p.content.map(part => part?.text ?? '').filter(Boolean).join('\n');
      if (text && !/^\s*(?:<environment_context>|# AGENTS\.md instructions|<user_preferences>)/.test(text)) {
        promptFallback.push([text, at]);
      }
    }
    if (['function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call', 'mcp_tool_call'].includes(p.type)) {
      const key = p.call_id ?? p.id ?? Symbol();
      if (calls.has(key)) continue;
      const id = calls.size + 1;
      calls.set(key, id);
      record({ event: 'tool_start', id, at, kind: p.type, name: safeName(p.name) });
    }
    if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const id = calls.get(p.call_id);
      if (id) record({ event: 'tool_output', id, at });
    }
  }
  flushPrompts();
  const span = Date.parse(lastEnd) - Date.parse(firstStart);
  return {
    session, model, usage: latestUsage ?? null, usageScope: 'thread_cumulative',
    completedTurns, abortedTurns, openTurns: turn.size, invalidLines,
    prompts: promptCount, toolCalls: calls.size, activeTurnMs,
    sessionSpanMs: span >= 0 ? span : null,
  };
}

export function execEventCollector(record) {
  const generic = new Set();
  const typed = new Set();
  const shell = new Set();
  let session;
  let usage;
  let turnStatus;
  let invalidLines = 0;
  return {
    line(line) {
      if (!line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        invalidLines++;
        return;
      }
      if (event?.type === 'thread.started') session = opaqueId(event.thread_id);
      if (event?.type === 'turn.completed') {
        usage = usageRecord(event.usage);
        turnStatus = 'completed';
        record({ event: 'turn_completed', usage });
      }
      if (event?.type === 'turn.failed' || event?.type === 'error') {
        if (event.type === 'turn.failed' || turnStatus !== 'completed') turnStatus = 'failed';
        record({ event: 'provider_error', kind: event.type });
      }
      const item = event?.item;
      if (!['item.started', 'item.completed'].includes(event?.type) || !item) return;
      const kinds = ['tool_call', 'command_execution', 'file_change', 'mcp_tool_call',
        'web_search', 'collab_tool_call', 'dynamic_tool_call'];
      if (!kinds.includes(item.type)) return;
      const id = safeName(item.id) ?? Symbol();
      if (item.type === 'tool_call') generic.add(id);
      else typed.add(id);
      if (item.type === 'command_execution') shell.add(id);
      record({
        event: event.type === 'item.started' ? 'tool_started' : 'tool_completed',
        kind: item.type, id: safeName(item.id),
        name: safeName(item.tool ?? item.name), status: safeName(item.status),
        exitCode: Number.isInteger(item.exit_code) ? item.exit_code : undefined,
      });
    },
    summary() {
      return {
        session, usage: usage ?? null, turnStatus: turnStatus ?? 'unknown', invalidLines,
        toolCalls: generic.size || typed.size, commandExecutions: shell.size,
      };
    },
  };
}
