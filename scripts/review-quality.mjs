import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const reviewers = ['team', 'policy', 'pr'];
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const ratio = (numerator, denominator) => ({ numerator, denominator, value: denominator ? numerator / denominator : null });
const candidateKey = ({ base, head }) => base + ':' + head;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function findingKey(capture, finding, index) {
  return digest([candidateKey(capture), capture.reviewer, capture.model, index, finding.id,
    finding.path, finding.line, finding.severity, finding.message, finding.impact, finding.reproduction,
    finding.receiver, finding.operation]);
}

export function scoreReviewQuality(suite, grades, captures) {
  if (!text(suite?.id) || !Array.isArray(suite.cases) || !suite.cases.length ||
      !Array.isArray(suite.reviewers) || !suite.reviewers.length || new Set(suite.reviewers).size !== suite.reviewers.length ||
      suite.reviewers.some(reviewer => !reviewers.includes(reviewer))) {
    throw new Error('Expected a suite id, candidate cases and unique known reviewers');
  }
  if (!grades || typeof grades !== 'object' || Array.isArray(grades)) throw new Error('Expected a grades object');

  const cases = new Map();
  for (const item of suite.cases) {
    if (!text(item?.id) || !sha(item.base) || !sha(item.head) || item.base === item.head || !Array.isArray(item.defects) ||
        item.defects.some(defect => !text(defect?.id) || ![0, 1, 2, 3].includes(defect.severity) || !text(defect.evidence)) ||
        new Set(item.defects.map(defect => defect.id)).size !== item.defects.length ||
        cases.has(candidateKey(item)) || [...cases.values()].some(row => row.id === item.id)) {
      throw new Error('Invalid or duplicate candidate case');
    }
    cases.set(candidateKey(item), item);
  }

  const runs = new Map();
  for (const capture of captures) {
    if (!sha(capture?.base) || !sha(capture?.head)) throw new Error('Invalid capture candidate SHA');
    const key = candidateKey(capture);
    if (!cases.has(key) || !suite.reviewers.includes(capture.reviewer) ||
        !Array.isArray(capture.findings) || (capture.reviewer === 'team' ? capture.model !== null : !text(capture.model)) ||
        capture.findings.some(row => !text(row?.path) || !Number.isSafeInteger(row.line) || row.line < 1 ||
          ![0, 1, 2, 3].includes(row.severity))) {
      throw new Error('Invalid capture or capture outside this suite');
    }
    const runKey = key + ':' + capture.reviewer;
    if (runs.has(runKey)) throw new Error('Multiple captures for the same candidate and reviewer');
    runs.set(runKey, capture);
  }

  const usedGrades = new Set();
  const reports = suite.reviewers.map(reviewer => {
    const missingCases = [];
    const details = [];
    const models = new Set();
    const totals = { known: 0, matched: 0, critical: 0, criticalMatched: 0, new: 0, false: 0, duplicate: 0, ungraded: 0 };
    for (const [key, item] of cases) {
      const capture = runs.get(key + ':' + reviewer);
      if (!capture) {
        missingCases.push(item.id);
        continue;
      }
      models.add(capture.model);
      const known = new Map(item.defects.map(defect => [defect.id, defect]));
      const matched = new Set();
      const discovered = new Set();
      const findings = capture.findings.map((finding, index) => {
        const id = findingKey(capture, finding, index);
        const grade = Object.hasOwn(grades, id) ? grades[id] : undefined;
        let status = 'ungraded';
        if (grade !== undefined) {
          usedGrades.add(id);
          if (!text(grade?.evidence)) throw new Error('A grade requires independent evidence: ' + id);
          if (grade.status === 'known' && known.has(grade.defect)) {
            status = matched.has(grade.defect) ? 'duplicate' : 'matched';
            matched.add(grade.defect);
          } else if (grade.status === 'new' && text(grade.defect) && !known.has(grade.defect)) {
            status = discovered.has(grade.defect) ? 'duplicate' : 'new';
            discovered.add(grade.defect);
          } else if (grade.status === 'false' && grade.defect === undefined) {
            status = 'false';
          } else {
            throw new Error('Invalid grade or unknown defect: ' + id);
          }
        }
        if (status !== 'matched') totals[status]++;
        return { id, path: finding.path, line: finding.line, severity: finding.severity, status,
          ...(grade?.defect !== undefined && { defect: grade.defect }) };
      });
      const critical = item.defects.filter(defect => defect.severity <= 1);
      totals.known += known.size;
      totals.matched += matched.size;
      totals.critical += critical.length;
      totals.criticalMatched += critical.filter(defect => matched.has(defect.id)).length;
      const unmatched = item.defects.filter(defect => !matched.has(defect.id)).map(defect => defect.id);
      details.push({ case: item.id, base: item.base, head: item.head, findings, unmatched });
    }
    if (models.size > 1) throw new Error('Multiple models captured for the same reviewer: ' + reviewer);
    const valid = totals.matched + totals.new;
    const adjudicated = valid + totals.false + totals.duplicate;
    return {
      reviewer, model: [...models][0] ?? null, scoredCases: details.length, missingCases,
      complete: missingCases.length === 0 && totals.ungraded === 0,
      recall: ratio(totals.matched, totals.known),
      criticalRecall: ratio(totals.criticalMatched, totals.critical),
      precision: ratio(valid, adjudicated),
      gradingCoverage: ratio(adjudicated, adjudicated + totals.ungraded),
      totals, details,
    };
  });
  if (Object.keys(grades).some(id => !usedGrades.has(id))) throw new Error('Grades include findings absent from these captures');
  return { suite: suite.id, cases: cases.size, reports };
}

function markdownReport(report) {
  const score = ({ value, numerator, denominator }) =>
    value === null ? '—' : (value * 100).toFixed(1) + '% (' + numerator + '/' + denominator + ')';
  return [
    '| 검수 | 실행 사례 | 재현율 | P0·P1 재현율 | 정밀도 | 오탐 | 중복 | 미판정 | 상태 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    ...report.reports.map(row => [
      row.reviewer, row.scoredCases + '/' + report.cases, score(row.recall), score(row.criticalRecall),
      score(row.precision), row.totals.false, row.totals.duplicate, row.totals.ungraded,
      row.complete ? '완료' : '미완료',
    ].join(' | ')).map(row => '| ' + row + ' |'),
  ].join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const inputs = process.argv.slice(2);
    const markdown = inputs[0] === '--markdown';
    const [suiteFile, gradesFile, ...captures] = markdown ? inputs.slice(1) : inputs;
    if (!suiteFile || !gradesFile) {
      throw new Error('Usage: node scripts/review-quality.mjs [--markdown] SUITE.json GRADES.json [CAPTURE.json ...]');
    }
    const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    const report = scoreReviewQuality(read(suiteFile), read(gradesFile), captures.map(read));
    console.log(markdown ? markdownReport(report) : JSON.stringify(report, null, 2));
    if (report.reports.some(row => !row.complete)) process.exitCode = 2;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
