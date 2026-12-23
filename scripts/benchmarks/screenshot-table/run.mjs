import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { basePrompt, tablePolicy, infer, reviewPrompt } from '../../screenshot-table-inference.mjs';

const sol = 'gpt-6.2-sol';
const astra = 'gpt-6.3-astra';
const sha256 = value => createHash('sha256').update(value).digest('hex');

function score(table, { headers, rows }) {
  const expected = [headers, ...rows];
  const actual = table ? [table.headers, ...table.rows] : [];
  const differences = [];
  let total = 0;
  let wrong = 0;
  for (let row = 0; row < Math.max(expected.length, actual.length); row++) {
    const width = expected[row]?.length ?? 0;
    total += width;
    for (let column = 0; column < Math.max(width, actual[row]?.length ?? 0); column++) {
      if (expected[row]?.[column] !== actual[row]?.[column]) {
        if (column < width) wrong++;
        differences.push({ row, column });
      }
    }
  }
  return { correct: total - wrong, total, exact: isDeepStrictEqual(expected, actual), differences };
}

const [fixtureDir, output, repeatArg = '2'] = process.argv.slice(2);
const repeats = Number(repeatArg);
if (!fixtureDir || !output || !Number.isInteger(repeats) || repeats < 1) {
  throw new Error('Usage: node run.mjs FIXTURE_DIR NEW_RESULT_JSONL [REPEATS]');
}
const cases = JSON.parse(readFileSync(join(fixtureDir, 'answer-key.json'), 'utf8').replace(/^\uFEFF/, ''));
writeFileSync(output, '', { flag: 'wx' });
const cwd = mkdtempSync(join(tmpdir(), 'snapflow-table-inference-'));
try {
  for (let repeat = 0; repeat < repeats; repeat++) {
    for (const [index, fixture] of cases.entries()) {
      const plan = [
        ['sol-baseline', sol, basePrompt],
        ['astra-baseline', astra, basePrompt],
        ['sol-policy', sol, basePrompt + tablePolicy],
      ];
      const offset = (index + repeat) % plan.length;
      const image = resolve(fixtureDir, fixture.id + '.png');
      const imageSha256 = sha256(readFileSync(image));
      const record = (condition, { table, ...metadata }) => {
        const result = { condition, repeat: repeat + 1, case: fixture.id, imageSha256,
          ...metadata, ...score(table, fixture) };
        appendFileSync(output, JSON.stringify(result) + '\n');
        console.log(condition, repeat + 1, fixture.id, result.correct + '/' + result.total, result.exact);
      };
      for (const [condition, model, prompt] of [...plan.slice(offset), ...plan.slice(0, offset)]) {
        const draft = await infer({ image, model, prompt, cwd });
        record(condition, draft);
        if (condition === 'sol-policy') {
          record('sol-review', await infer({ image, model, prompt: reviewPrompt(draft.table), cwd }));
        }
      }
    }
  }
} finally {
  rmdirSync(cwd);
}
