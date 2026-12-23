import assert from 'node:assert/strict';
import test from 'node:test';
import { toMarkdown } from '../screenshot-table.mjs';
import { validTable } from '../screenshot-table-inference.mjs';

test('preserves row order, literal symbols, blank cells and unreadable cells', () => {
  const table = {
    headers: ['ID', '메모'],
    rows: [['00581', '포장 | 현장'], ['00581', ''], ['00000', null]],
  };
  assert.equal(validTable(table), true);
  assert.equal(toMarkdown(table), [
    '| ID | 메모 |', '| --- | --- |', '| 00581 | 포장 &#124; 현장 |',
    '| 00581 |  |', '| 00000 | 〔판독 불가〕 |', '',
  ].join('\n'));
});

test('rejects ragged rows and non-string values', () => {
  assert.equal(validTable({ headers: ['A', 'B'], rows: [['x']] }), false);
  assert.equal(validTable({ headers: ['A'], rows: [[581]] }), false);
  assert.equal(validTable({ headers: [], rows: [] }), false);
});

test('renders model text as literal text in Markdown', () => {
  assert.equal(toMarkdown({ headers: ['A'], rows: [['<b>\n[x]']] }),
    '| A |\n| --- |\n| &#60;b&#62; &#91;x&#93; |\n');
});
