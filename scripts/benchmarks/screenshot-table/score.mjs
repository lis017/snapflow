import { isDeepStrictEqual } from 'node:util';

export function score(table, { headers, rows }) {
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
