import { parseArgs } from 'node:util';
import { mkdtempSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basePrompt, tablePolicy, reviewPrompt, infer } from '../../screenshot-table-inference.mjs';
import { score } from './score.mjs';

const directory = fileURLToPath(new URL('./fixtures/', import.meta.url));
const order = ['compact-visit', 'clipped', 'receipt', 'compact-payout', 'compact', 'calendar'];

function usage({ input_tokens: input, output_tokens: output, cached_input_tokens: cached }) {
  if (![input, output, cached].every(value => Number.isSafeInteger(value) && value >= 0) || cached > input) {
    throw new Error('Invalid model usage');
  }
  return { total: input + output, uncached: input + output - cached };
}

export async function compare(cases, evaluate, { full = false } = {}) {
  const totals = {
    lean: { tokens: 0, uncached: 0, elapsedMs: 0, exact: 0 },
    guarded: { tokens: 0, uncached: 0, elapsedMs: 0, exact: 0 },
  };
  const results = [];
  let firstFailureCalls = null;
  for (const [index, fixture] of cases.entries()) {
    const evaluateLean = () => evaluate(fixture, basePrompt);
    const evaluateGuarded = async () => {
      const draft = await evaluate(fixture, basePrompt + tablePolicy);
      const review = await evaluate(fixture, reviewPrompt(draft.table));
      return [draft, review];
    };
    // Alternate whole arms so the same arm does not always benefit from the warmed prefix.
    let lean, guarded;
    if (index % 2 === 0) {
      lean = [await evaluateLean()];
      guarded = await evaluateGuarded();
    } else {
      guarded = await evaluateGuarded();
      lean = [await evaluateLean()];
    }
    const result = { fixture: fixture.id, imageSha256: fixture.imageSha256 };
    for (const [arm, calls] of Object.entries({ lean, guarded })) {
      const metrics = score(calls.at(-1).table, fixture);
      result[arm] = { ...metrics, calls: calls.map(({ table, ...metadata }) => metadata) };
      totals[arm].exact += Number(metrics.exact);
      for (const call of calls) {
        const tokens = usage(call.usage);
        totals[arm].tokens += tokens.total;
        totals[arm].uncached += tokens.uncached;
        totals[arm].elapsedMs += call.elapsedMs;
      }
    }
    results.push(result);
    if (!result.lean.exact || !result.guarded.exact) {
      firstFailureCalls ??= results.length * 3;
      if (!full) break;
    }
  }
  const preferable = totals.lean.tokens < totals.guarded.tokens
    && totals.lean.uncached <= totals.guarded.uncached;
  const decision = firstFailureCalls !== null ? 'inspect-quality-failure'
    : preferable ? 'consider-removing-harness' : 'retain-harness';
  return { decision, expectedCases: cases.length, calls: results.length * 3, firstFailureCalls, totals, results };
}

async function main() {
  const { values } = parseArgs({ options: {
    model: { type: 'string' }, output: { type: 'string' }, full: { type: 'boolean' },
  } });
  if (!/^[a-z0-9][a-z0-9.-]*$/iu.test(values.model ?? '') || !values.output) {
    throw new Error('Usage: node release-check.mjs --model MODEL --output NEW_REPORT.json [--full]');
  }
  const allCases = JSON.parse(readFileSync(join(directory, 'answer-key.json'), 'utf8').replace(/^\uFEFF/, ''));
  const fixtures = order.map(id => {
    const fixture = allCases.find(item => item.id === id);
    const image = join(directory, id + '.png');
    const imageSha256 = createHash('sha256').update(readFileSync(image)).digest('hex');
    return { ...fixture, image, imageSha256 };
  });
  const cliVersion = execFileSync('codex', ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
  const report = { model: values.model, reasoning: 'medium', cliVersion, full: Boolean(values.full) };
  writeFileSync(values.output, JSON.stringify({ ...report, state: 'running' }), { flag: 'wx' });
  const cwd = mkdtempSync(join(tmpdir(), 'snapflow-release-eval-'));
  try {
    const result = await compare(fixtures, async (fixture, prompt) => {
      return infer({ image: fixture.image, model: values.model, prompt, cwd, disableTools: true });
    }, { full: values.full });
    writeFileSync(values.output, JSON.stringify({ ...report, state: 'completed', ...result }, null, 2) + '\n');
    console.log(JSON.stringify({ decision: result.decision, evaluated: result.results.length,
      calls: result.calls, hypotheticalFullCalls: fixtures.length * 3, totals: result.totals }));
  } catch (error) {
    writeFileSync(values.output, JSON.stringify({ ...report, state: 'failed' }) + '\n');
    throw error;
  } finally {
    rmdirSync(cwd);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
