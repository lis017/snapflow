import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const prefix = process.env.TOKENIZER_PREFIX;
const ref = process.argv[2] ?? 'harness-replay-validated';
if (!prefix) throw new Error('Set TOKENIZER_PREFIX to a prefix containing js-tiktoken.');
const require = createRequire(resolve(prefix, 'package.json'));
const { getEncoding } = require('js-tiktoken');
const { version } = require(resolve(prefix, 'node_modules/js-tiktoken/package.json'));
if (version !== '1.0.21') throw new Error('Use js-tiktoken@1.0.21 for this measurement.');
const encoding = getEncoding('o200k_base');
const generator = fileURLToPath(new URL('./task-context.mjs', import.meta.url));
const run = (...args) => execFileSync(process.execPath, [generator, ...args], { encoding: 'utf8' });
const tasks = run('--list').trim().split(/\r?\n/);

function measure(input) {
  return { tokens: encoding.encode(input).length, sha256: createHash('sha256').update(input).digest('hex') };
}

const cases = tasks.map((name) => {
  const full = measure(run(name, '--ref=' + ref, '--full'));
  const focused = measure(run(name, '--ref=' + ref));
  return { task: name, full, focused };
});
const full = cases.reduce((sum, item) => sum + item.full.tokens, 0);
const focused = cases.reduce((sum, item) => sum + item.focused.tokens, 0);
console.log(JSON.stringify({
  source: ref, tokenizer: 'js-tiktoken@' + version, encoding: 'o200k_base',
  scope: 'Cold task context text generated on demand; excludes model/session/tool serialization overhead',
  cases, total: { full, focused, saved: full - focused, reductionPct: +(100 * (full - focused) / full).toFixed(2) },
}, null, 2));
