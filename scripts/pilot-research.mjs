import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createTrace, exportTrace } from './pilot-research-trace.mjs';

const kind = { 문제: 'problem', 관찰: 'observation', 요청: 'request' };
const categories = [
  ['registration', /사진|등록|추출|초안/],
  ['scheduling', /일정|방문|리뷰 마감|재지원/],
  ['notification', /알림|이메일|발송/],
  ['access', /인증|로그인|접속/],
];
const looksPrivate = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b01[016789][-\s]?\d{3,4}[-\s]?\d{4}\b|https?:\/\//i;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const noteId = /^note-[0-9]{1,8}$/;
const sourceId = /^(guide|goal)-[0-9]{1,8}$/;
const structuredFileLimit = 2 * 1024 * 1024;
const configKeys = new Set(['schema', 'purpose', 'sources', 'notes']);
const normalize = value => value.normalize('NFKC').toLowerCase();
const safeText = (value, min, max) => typeof value === 'string' &&
  value.trim().length >= min && value.length <= max && value.isWellFormed() &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) && !looksPrivate.test(normalize(value));
const labelsFor = quote => categories.filter(([, pattern]) => pattern.test(normalize(quote))).map(([label]) => label);
const evidenceFor = (id, line, quote, start) => ({ sourceId: id, line, quote, start, end: start + quote.length });
const hold = step => ({ status: 'held', step });

function readJson(path, limit = 256 * 1024) {
  const info = statSync(path);
  if (!info.isFile() || info.size > limit) throw new Error('INPUT_FILE_INVALID');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function admission(note) {
  if (note.approved !== true) return hold('approval');
  if (typeof note.text !== 'string' || !note.text.trim() || note.text.length > 1_600) return hold('input');
  if (!safeText(note.text, 1, 1_600)) return hold('redaction');
  return null;
}

function legacyObservations(note) {
  const observations = [];
  for (const match of note.text.matchAll(/^(문제|관찰|요청)[ \t]*[:：][ \t]*([^\r\n]+)/gm)) {
    const quote = match[2].trim();
    if (quote.length < 6 || quote.length > 180) continue;
    const start = match.index + match[0].lastIndexOf(match[2]) + match[2].indexOf(quote);
    const labels = labelsFor(quote);
    observations.push({ kind: kind[match[1]], labels: labels.length ? labels : ['other'],
      evidence: { quote, start, end: start + quote.length } });
    if (observations.length === 6) break;
  }
  return observations;
}

function structuredObservations(note) {
  if (!['survey', 'interview'].includes(note.type)) return [];
  const observations = [];
  let line = 0;
  for (const match of note.text.matchAll(/[^\r\n\u0085\u2028\u2029]*(?:\r\n|[\r\n\u0085\u2028\u2029]|$)/g)) {
    if (!match[0]) break;
    line++;
    const row = match[0].replace(/[\r\n\u0085\u2028\u2029]+$/, '');
    const prefix = /^([^:： \t]+)[ \t]*[:：][ \t]*/.exec(row);
    const speaker = prefix && /^(응답자|참여자|답변)$/.test(normalize(prefix[1])) ? prefix : null;
    if (note.type === 'interview' && !speaker) continue;
    const content = row.slice(speaker?.[0].length ?? 0);
    const quote = content.trim();
    if (!quote) continue;
    if (quote.length > 180 || observations.length >= 12) return null;
    const start = match.index + (speaker?.[0].length ?? 0) + content.indexOf(quote);
    const labels = labelsFor(quote);
    const markedKind = /^(문제|관찰|요청)[ \t]*:/.exec(normalize(quote))?.[1];
    observations.push({ kind: kind[markedKind] ?? 'observation', labels: labels.length ? labels : ['other'],
      evidence: evidenceFor(note.id, line, quote, start) });
  }
  return observations;
}

function approvedSources(sources) {
  const records = new Map();
  const ids = new Set();
  for (const source of sources) {
    if (typeof source?.id !== 'string' || !sourceId.test(source.id) || ids.has(source.id)) throw new Error('SOURCE_ID_INVALID');
    ids.add(source.id);
    if (source.approved !== true || !safeText(source.text, 6, 180) || /[\r\n\u0085\u2028\u2029]/.test(source.text) ||
        !Array.isArray(source.keywords) || source.keywords.length < 1 || source.keywords.length > 8) continue;
    const keywords = [...new Set(source.keywords.filter(key => safeText(key, 2, 30))
      .map(key => normalize(key.trim())).filter(key => normalize(source.text).includes(key)))];
    if (keywords.length) records.set(source.id, { text: source.text, keywords });
  }
  return records;
}

function findSources(purpose, evidence, sources) {
  const question = normalize(purpose);
  const response = normalize(evidence.map(item => item.quote).join('\n'));
  const ranked = [...sources].map(([id, record]) => ({ id, record,
    score: record.keywords.filter(key => question.includes(key) && response.includes(key)).length,
  })).filter(candidate => candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return ['guide-', 'goal-'].flatMap(prefix => ranked.filter(candidate => candidate.id.startsWith(prefix))
    .slice(0, 2).map(({ id, record }) => evidenceFor(id, 1, record.text, 0)));
}

function verifyEvidence(evidence, id, text) {
  return evidence?.sourceId === id && Number.isInteger(evidence.start) && Number.isInteger(evidence.end) &&
    evidence.start >= 0 && evidence.start < evidence.end && evidence.end <= text.length &&
    !/[\r\n\u0085\u2028\u2029]/.test(evidence.quote) && text.slice(evidence.start, evidence.end) === evidence.quote &&
    evidence.line === text.slice(0, evidence.start).split(/\r\n|[\r\n\u0085\u2028\u2029]/).length;
}

function reviewFinding(note, observations, selected, sources) {
  const citations = observations.map(item => item.evidence);
  if (!citations.every(evidence => verifyEvidence(evidence, note.id, note.text)) ||
      !selected.every(evidence => verifyEvidence(evidence, evidence.sourceId, sources.get(evidence.sourceId).text))) {
    return hold('evidence');
  }
  if (!selected.some(evidence => evidence.sourceId.startsWith('guide-'))) return hold('guide');
  const reasons = [];
  if (observations.some(item => item.labels.length > 1 || item.labels.includes('other'))) reasons.push('ambiguous-classification');
  if (!selected.some(item => item.sourceId.startsWith('goal-'))) reasons.push('no-matching-goal');
  const submission = note.review;
  const decisionValid = ['approved', 'rejected'].includes(submission?.decision) &&
    ['confirmed', 'classification', 'relevance', 'evidence'].includes(submission.reason) &&
    Array.isArray(submission.evidence) && submission.evidence.length === citations.length + selected.length &&
    [...citations, ...selected].every(expected => submission.evidence.some(actual =>
      actual?.sourceId === expected.sourceId && actual.line === expected.line && actual.start === expected.start &&
      actual.end === expected.end && actual.quote === expected.quote));
  if (submission && !decisionValid) return hold('review-evidence');
  if (submission?.decision === 'rejected') return hold('review-rejected');
  return { status: 'ready', observations, selected, review: submission
    ? { status: 'approved', reason: submission.reason, origin: 'operator-attested' }
    : { status: 'pending', reasons } };
}

function retryIds(previous, schema, ids) {
  if (previous === undefined) return;
  if (previous?.schema !== schema || !Array.isArray(previous.receipts) ||
      typeof previous.runId !== 'string' || !uuid.test(previous.runId) || previous.receipts.length > 50) throw new Error('RETRY_RECEIPT_INVALID');
  const previousIds = new Set();
  const held = new Set();
  for (const receipt of previous.receipts) {
    if (typeof receipt?.id !== 'string' || !noteId.test(receipt.id) || previousIds.has(receipt.id) || !['held', 'ready'].includes(receipt.status)) {
      throw new Error('RETRY_RECEIPT_INVALID');
    }
    previousIds.add(receipt.id);
    if (receipt.status === 'held') held.add(receipt.id);
  }
  if (ids.size !== held.size || [...ids].some(id => !held.has(id))) throw new Error('RETRY_MUST_MATCH_HELD_NOTES');
}

function run(input, previous, trace, runId) {
  const legacy = Array.isArray(input);
  const schema = legacy ? 1 : 2;
  if (!legacy && (input?.schema !== 2 || Object.keys(input).some(key => !configKeys.has(key)) ||
      !safeText(input.purpose, 2, 180) || !Array.isArray(input.sources) || input.sources.length > 40)) {
    throw new Error('RESEARCH_INPUT_INVALID');
  }
  const notes = legacy ? input : input.notes;
  if (!Array.isArray(notes) || notes.length < 1 || notes.length > 50) throw new Error('NOTE_COUNT_INVALID');
  const ids = new Set();
  for (const note of notes) {
    if (typeof note?.id !== 'string' || !noteId.test(note.id) || ids.has(note.id)) throw new Error('NOTE_ID_INVALID');
    ids.add(note.id);
  }
  retryIds(previous, schema, ids);
  const entries = trace.stage('admission', () => notes.map(note => ({ note, item: admission(note) })));
  trace.stage('classify-and-summarize', () => {
    for (const entry of entries) {
      if (entry.item) continue;
      entry.observations = legacy ? legacyObservations(entry.note) : structuredObservations(entry.note);
      if (!entry.observations) entry.item = hold('segment-limit');
      else if (!entry.observations.length) entry.item = hold('evidence');
    }
    return entries;
  });
  const sources = trace.stage('select-sources', () => {
    const approved = legacy ? new Map() : approvedSources(input.sources);
    for (const entry of entries) {
      if (!entry.item && !legacy) entry.selected = findSources(input.purpose, entry.observations.map(item => item.evidence), approved);
    }
    return approved;
  });
  trace.stage('validate-and-review', () => {
    for (const entry of entries) {
      if (entry.item) continue;
      entry.item = legacy ? { status: 'ready', observations: entry.observations }
        : reviewFinding(entry.note, entry.observations, entry.selected, sources);
    }
    return entries;
  });

  const receipts = [];
  const findings = [];
  const aggregate = new Map();
  for (const { note, item } of entries) {
    receipts.push({ id: note.id, status: item.status, ...(item.step && { step: item.step }) });
    if (item.status !== 'ready') continue;
    const finding = { id: note.id, observations: item.observations };
    if (!legacy) Object.assign(finding, {
      type: note.type, sources: item.selected, review: item.review,
      ...(note.type === 'interview' && { summary: item.observations.map(({ evidence }) => ({
        paragraph: evidence.quote, evidence,
      })) }),
    });
    findings.push(finding);
    for (const { kind, labels } of item.observations) {
      for (const label of labels) {
        const key = kind + ':' + label;
        if (!aggregate.has(key)) aggregate.set(key, new Set());
        aggregate.get(key).add(note.id);
      }
    }
  }
  return { schema, runId, ...(previous && { retryOf: previous.runId }),
    receipts, findings, summary: Array.from(aggregate, ([category, noteIds]) => ({
      category, notes: noteIds.size, sourceIds: [...noteIds],
    })).sort((a, b) => b.notes - a.notes || a.category.localeCompare(b.category)) };
}

try {
  const [input, output, previous, ...extra] = process.argv.slice(2);
  if (!input || !output || extra.length) throw new Error('USAGE_NODE_PILOT_RESEARCH_INPUT_OUTPUT_OPTIONAL_PRIOR_REPORT');
  const runId = randomUUID();
  const prior = previous ? readJson(previous, structuredFileLimit) : undefined;
  const trace = createTrace(runId);
  const result = run(readJson(input, structuredFileLimit), prior, trace, runId);
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  const held = result.receipts.filter(receipt => receipt.status === 'held').length;
  const telemetry = await exportTrace(trace.finish(result.receipts.length, held, result.retryOf));
  console.log(JSON.stringify({ schema: result.schema, runId, receipts: result.receipts,
    ...(telemetry !== 'disabled' && { telemetry }) }));
  process.exitCode = held ? 2 : 0;
} catch (failure) {
  const safe = /^[A-Z_]+$/.test(failure.message) ? failure.message : 'LOCAL_RESEARCH_FAILED';
  console.error(safe);
  process.exitCode = 1;
}
