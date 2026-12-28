import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { dateContextFeatures } from '../src/device-date-features.mjs';

const corpus = JSON.parse(await readFile(new URL('./fixtures/device-dates-train.json', import.meta.url), 'utf8'));
const output = new URL('../src/device-date-model.json', import.meta.url);
const roles = Object.keys(corpus);
const counts = roles.map((role) => {
  const terms = new Map();
  for (const example of corpus[role]) {
    const context = example.split('<DATE>');
    assert.equal(context.length, 2);
    for (const feature of dateContextFeatures(...context)) {
      terms.set(feature, (terms.get(feature) ?? 0) + 1);
    }
  }
  return terms;
});
const vocabulary = [...new Set(counts.flatMap((terms) => [...terms.keys()]))].sort();
const totals = counts.map((terms) => [...terms.values()].reduce((sum, count) => sum + count, 0));

// Multinomial likelihood with Laplace smoothing, quantized relative to the other class.
const weights = Object.fromEntries(vocabulary.map((feature) => {
  const scores = counts.map((terms, index) =>
    Math.log(((terms.get(feature) ?? 0) + 1) / (totals[index] + vocabulary.length)));
  return [feature, scores.map((score) => Math.round(32 * (score - scores.at(-1))))];
}));
const serialized = JSON.stringify({ roles, weights }) + '\n';
if (process.argv.includes('--check')) {
  assert.equal(await readFile(output, 'utf8'), serialized, 'Regenerate the checked-in model');
} else {
  await writeFile(output, serialized);
}
console.log(JSON.stringify({
  examples: Object.values(corpus).flat().length, vocabulary: vocabulary.length,
  bytes: Buffer.byteLength(serialized), gzipBytes: gzipSync(serialized).length,
  brotliBytes: brotliCompressSync(serialized).length,
}));
