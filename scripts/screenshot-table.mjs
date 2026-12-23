import { mkdtempSync, rmdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { basePrompt, tablePolicy, infer, reviewPrompt } from './screenshot-table-inference.mjs';

export function toMarkdown({ headers, rows }) {
  const cell = value => {
    if (value === null) return '〔판독 불가〕';
    return value.replace(/[&<>|\\`*_\[\]~!$]/gu, char => '&#' + char.codePointAt(0) + ';')
      .replace(/\r\n?|\n/gu, ' ');
  };
  const line = cells => '| ' + cells.map(cell).join(' | ') + ' |';
  return [
    line(headers),
    line(headers.map(() => '---')),
    ...rows.map(line),
  ].join('\n') + '\n';
}

async function main([file, mode]) {
  if (!file || (mode !== undefined && mode !== '--review') || process.argv.length > 4) {
    throw new Error('Usage: node scripts/screenshot-table.mjs IMAGE.png [--review]');
  }
  const image = resolve(file);
  if (!statSync(image).isFile() || !/\.(png|jpe?g|webp)$/iu.test(image)) {
    throw new Error('Expected a PNG, JPEG, or WebP image file.');
  }
  const cwd = mkdtempSync(join(tmpdir(), 'snapflow-table-inference-'));
  try {
    const options = { image, model: 'gpt-6.2-sol', cwd, disableTools: true };
    const draft = await infer({ ...options, prompt: basePrompt + tablePolicy });
    const selected = mode === '--review'
      ? await infer({ ...options, prompt: reviewPrompt(draft.table) })
      : draft;
    if (!selected.table) throw new Error('The model did not return a valid table.');
    process.stdout.write(toMarkdown(selected.table));
  } finally {
    rmdirSync(cwd);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
