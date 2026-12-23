import { readFileSync } from 'node:fs';

const files = process.argv.slice(2);
if (!files.length) throw new Error('Usage: node summarize.mjs RESULTS.jsonl [...]');

const tuples = new Map();
for (const file of files) {
  for (const line of readFileSync(file, 'utf8').trim().split(/\r?\n/)) {
    const record = JSON.parse(line);
    const key = JSON.stringify([record.case, record.repeat, record.imageSha256]);
    const group = tuples.get(key) ?? new Map();
    if (group.has(record.condition)) throw new Error('Duplicate result for ' + key);
    group.set(record.condition, record);
    tuples.set(key, group);
  }
}
const conditions = ['sol-baseline', 'sol-policy', 'sol-review', 'astra-baseline'];
const results = Object.fromEntries(conditions.map(condition => [condition, {
  calls: 0, correct: 0, total: 0, exact: 0, renders: 0,
  input: 0, cached: 0, output: 0, elapsedMs: 0,
}]));
for (const [key, group] of tuples) {
  if (group.size !== conditions.length || conditions.some(condition => !group.has(condition))) {
    throw new Error('Incomplete comparison for ' + key);
  }
  for (const condition of conditions) {
    const row = group.get(condition);
    const summary = results[condition];
    const calls = condition === 'sol-review' ? [group.get('sol-policy'), row] : [row];
    summary.correct += row.correct;
    summary.total += row.total;
    summary.exact += Number(row.exact);
    summary.renders++;
    for (const call of calls) {
      summary.calls++;
      summary.input += call.usage.input_tokens;
      summary.cached += call.usage.cached_input_tokens;
      summary.output += call.usage.output_tokens;
      summary.elapsedMs += call.elapsedMs;
    }
  }
}
for (const summary of Object.values(results)) {
  summary.totalTokens = summary.input + summary.output;
  summary.uncachedInputPlusOutput = summary.totalTokens - summary.cached;
}
console.log(JSON.stringify(results, null, 2));
