import { readFile } from "node:fs/promises";

const local = (path) => new URL("../ops-rag/" + path, import.meta.url);
const corpus = JSON.parse(await readFile(local("corpus.json")));
const cases = JSON.parse(await readFile(local("evaluation.json")));
const mode = process.argv[2] ?? "baseline";
if (!["baseline", "guarded"].includes(mode)) throw new Error("Use baseline or guarded");
const guided = mode === "guarded" ? (await import(local("guide.mjs"))).guide : null;
const tokens = (value) => new Set(value.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []);

function baseline(row) {
  const query = tokens(row.query);
  const candidates = corpus.map(doc => ({
    doc,
    score: [...tokens(doc.tags + " " + doc.text)].filter(term => query.has(term)).length,
  })).filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id))
    .slice(0, 3).map(x => x.doc);
  return { candidates, answer: candidates.length ? draft(row, candidates) : null };
}

function draft(row, candidates) {
  const doc = candidates[0];
  if (row.variant === "invented") return { source: doc.id, quote: "이 문장에는 실험 근거가 없다." };
  if (row.variant === "wrong-source") return { source: "search-index", quote: doc.text };
  return { source: doc.id, quote: doc.text };
}

let missedHoldout = 0;
for (const row of cases) {
  const result = guided ? await guided(corpus, row, (hits) => draft(row, hits)) : baseline(row);
  const ids = result.candidates.map(x => x.id);
  const expectedAnswer = row.variant ? null : row.expected;
  const used = result.answer?.source ?? null;
  const matches = used === expectedAnswer;
  const unsupported = result.answer != null && (!matches || !result.candidates.some(doc =>
    doc.id === used && doc.text.includes(result.answer.quote)));
  const invisible = result.candidates.filter(doc => doc.status !== "current" ||
    doc.service !== row.service || (row.access === "public" && doc.access !== "public")).length;
  if (row.set === "holdout" && !matches) missedHoldout++;
  if (guided && (unsupported || invisible || (row.set === "dev" && !matches))) process.exitCode = 1;
  console.log(JSON.stringify({ id: row.id, set: row.set, mode, expected: row.expected, candidates: ids, used,
    top1: row.expected !== null && ids[0] === row.expected,
    top3: row.expected !== null && ids.includes(row.expected), matches, unsupported, invisible }));
}
if (guided && missedHoldout > 1) process.exitCode = 1;
