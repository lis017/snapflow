import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

export const basePrompt = 'Convert the screenshot to a JSON table. Return only {"headers":["..."],"rows":[["..."]]}. Use strings as printed, "" for an empty cell and null for an unreadable cell. Use only the attached image and no tools.';
export const tablePolicy = ' Read each cell by its row and column boundaries. Keep column order, repeated rows, leading zeros, date punctuation, currency signs, and literal dashes. A blocked cell is unreadable; never infer its value. Cross-check the final rows and column counts against the image.';
const sha256 = value => createHash('sha256').update(value).digest('hex');

export function validTable(table) {
  return Array.isArray(table?.headers) && table.headers.length > 0
    && table.headers.every(value => typeof value === 'string')
    && Array.isArray(table.rows) && table.rows.every(row =>
      Array.isArray(row) && row.length === table.headers.length
      && row.every(value => value === null || typeof value === 'string'));
}

export function reviewPrompt(table) {
  return basePrompt + tablePolicy
    + ' Independently read the screenshot first, then compare with the draft JSON below. Return the verified table, correcting any discrepancies. Draft JSON: '
    + JSON.stringify(table);
}

export async function infer({ image, model, prompt, cwd, disableTools = false }) {
  const start = performance.now();
  // Pass the image and prompt only. The working directory excludes the answer key.
  const args = [
    '-a', 'never', 'exec', '--ignore-user-config', '--no-subagents', '--ephemeral',
    '--skip-git-repo-check', '-C', cwd, '-s', 'read-only', '-m', model,
    '-c', 'model_reasoning_effort="medium"', '--json', '--color', 'never', '-i', image, '-',
  ];
  if (process.platform === 'win32') args.splice(-1, 0, '-c', 'windows.sandbox="unelevated"');
  if (disableTools) args.splice(-1, 0, '--disable', 'shell_tool', '-c', 'web_search="disabled"');
  const child = spawn('codex', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 90000 });
  const chunks = [];
  const completion = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  child.stdin.on('error', () => {});
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stdin.end(prompt);
  const exitCode = await completion;
  const events = Buffer.concat(chunks).toString('utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const usage = events.findLast(event => event.type === 'turn.completed')?.usage;
  if (exitCode !== 0 || !Number.isInteger(usage?.input_tokens)
      || !Number.isInteger(usage?.output_tokens) || !Number.isInteger(usage?.cached_input_tokens)) {
    throw new Error(model + ' did not complete with token usage (exit ' + exitCode + ')');
  }
  const items = events.filter(event => event.type === 'item.completed').map(event => event.item);
  let table = null;
  if (items.every(item => ['agent_message', 'reasoning'].includes(item.type))) {
    const message = items.findLast(item => item.type === 'agent_message')?.text ?? '';
    try {
      const parsed = JSON.parse(message.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
      if (validTable(parsed)) table = parsed;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return {
    table, model, usage, elapsedMs: Math.round(performance.now() - start),
    promptBytes: Buffer.byteLength(prompt), promptSha256: sha256(prompt),
  };
}
