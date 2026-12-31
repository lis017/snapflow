import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findingKey, scoreReviewQuality } from '../review-quality.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scorer = join(root, 'scripts/review-quality.mjs');
const loop = join(root, 'scripts/review-loop.mjs');
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const suite = { id: 'review-quality-v1', reviewers: ['pr', 'policy'], cases: [{
  id: 'candidate', base, head, defects: [
    { id: 'wrong-date', severity: 1, evidence: 'Confirmation must precede date storage' },
    { id: 'typo', severity: 3, evidence: 'Expected plain label' },
  ],
}] };
const capture = { base, head, reviewer: 'pr', model: 'fixture', findings: [
  { path: 'Fixture.ts', line: 10, severity: 2 },
  { path: 'Fixture.ts', line: 11, severity: 1 },
  { path: 'Fixture.ts', line: 12, severity: 3 },
  { path: 'Fixture.ts', line: 13, severity: 2 },
  { path: 'Fixture.ts', line: 14, severity: 2 },
] };

test('reports known recall, critical recall, new defects, duplicates, false and pending grades', () => {
  const grades = Object.fromEntries([
    { status: 'known', defect: 'wrong-date', evidence: 'Same confirmed date mistake' },
    { status: 'known', defect: 'wrong-date', evidence: 'Same issue at the caller' },
    { status: 'new', defect: 'wrong-label', evidence: 'Different label confirmed' },
    { status: 'false', evidence: 'Label is deliberate in this state' },
  ].map((grade, index) => [findingKey(capture, capture.findings[index], index), grade]));
  const report = scoreReviewQuality(suite, grades, [capture]);
  const [pr, policy] = report.reports;
  assert.deepEqual(pr.recall, { numerator: 1, denominator: 2, value: 0.5 });
  assert.equal(pr.criticalRecall.value, 1);
  assert.equal(pr.precision.value, 0.5);
  assert.equal(pr.gradingCoverage.value, 0.8);
  assert.equal(pr.complete, false);
  assert.deepEqual(pr.details[0].unmatched, ['typo']);
  assert.deepEqual(pr.details[0].findings.map(row => row.status), ['matched', 'duplicate', 'new', 'false', 'ungraded']);
  assert.deepEqual(policy.missingCases, ['candidate']);
  assert.equal(policy.recall.value, null);
  assert.throws(() => scoreReviewQuality(suite, grades, [{ ...capture, findings: [] }]), /absent/);
  assert.throws(() => scoreReviewQuality(suite, {}, [{ ...capture, head: 'c'.repeat(40) }]), /outside/);
  assert.throws(() => scoreReviewQuality(suite, grades, [{ ...capture, base: [base], head: [head] }]), /candidate SHA/);
  assert.throws(() => scoreReviewQuality(suite, {}, [capture, capture]), /Multiple captures/);
  const retry = scoreReviewQuality(suite, {}, [{ ...capture, reviewer: 'policy', findings: [] }]).reports[1];
  assert.equal(retry.complete, true);
  assert.equal(retry.recall.value, 0);
  assert.equal(retry.precision.value, null);
});

test('captures and scores a synthetic candidate through the actual local CLI', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'snapflow-review-quality-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const workspace = join(scratch, 'candidate');
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
  const write = (path, value) => writeFileSync(join(scratch, path), JSON.stringify(value));
  const output = args => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', windowsHide: true });
  git(scratch, 'init', '-q');
  writeFileSync(join(scratch, 'AGENTS.md'), 'Review display-label changes.\n');
  const source = 'frontend/src/Label.ts';
  mkdirSync(dirname(join(scratch, source)), { recursive: true });
  writeFileSync(join(scratch, source), "export const label = 'Save';\n");
  git(scratch, 'add', '--all');
  git(scratch, 'commit', '-qm', 'base');
  const fixtureBase = git(scratch, 'rev-parse', 'HEAD');
  git(scratch, 'worktree', 'add', '-qd', workspace, fixtureBase);
  writeFileSync(join(workspace, source), "export const label = 'Confirm';\n");
  git(workspace, 'commit', '-qam', 'update display label');
  const fixtureHead = git(workspace, 'rev-parse', 'HEAD');
  const captureArgs = [loop, fixtureBase, workspace, '--quality-team'];

  writeFileSync(join(workspace, source), 'dirty');
  assert.equal(output(captureArgs).status, 1);
  git(workspace, 'restore', '--', source);
  const captured = output(captureArgs);
  assert.equal(captured.status, 0, captured.stderr);
  assert.deepEqual(JSON.parse(captured.stdout), { base: fixtureBase, head: fixtureHead, reviewer: 'team', model: null, findings: [] });
  assert.equal(git(workspace, 'rev-parse', 'HEAD'), fixtureHead);
  assert.equal(git(workspace, 'status', '--porcelain'), '');
  write('suite.json', { id: 'clean-label', reviewers: ['team'], cases: [
    { id: 'clean-label', base: fixtureBase, head: fixtureHead, defects: [] },
  ] });
  write('grades.json', {});
  write('capture.json', JSON.parse(captured.stdout));
  const scoreArgs = [scorer, join(scratch, 'suite.json'), join(scratch, 'grades.json')];
  const incomplete = output(scoreArgs);
  assert.equal(incomplete.status, 2, incomplete.stderr);
  const report = output([...scoreArgs, join(scratch, 'capture.json')]);
  assert.equal(report.status, 0, report.stderr);
  const [team] = JSON.parse(report.stdout).reports;
  assert.equal(team.complete, true);
  assert.equal(team.precision.value, null);
  assert.equal(team.recall.value, null);
  const java = 'backend/src/main/java/Sample.java';
  mkdirSync(dirname(join(workspace, java)), { recursive: true });
  writeFileSync(join(workspace, java), [
    'import org.springframework.transaction.annotation.Transactional;',
    'import org.springframework.kafka.core.KafkaTemplate;',
    'class Sample {',
    '  KafkaTemplate<String, String> broker;',
    '  @Transactional void save() {',
    '    broker.send("topic", "event");',
    '  }',
    '}',
  ].join('\n') + '\n');
  git(workspace, 'add', '--', java);
  git(workspace, 'commit', '-qm', 'Add synthetic pre-commit publication');
  const defectHead = git(workspace, 'rev-parse', 'HEAD');
  const defectCapture = output(captureArgs);
  assert.equal(defectCapture.status, 0, defectCapture.stderr);
  const diagnosed = JSON.parse(defectCapture.stdout);
  assert.equal(diagnosed.head, defectHead);
  assert.deepEqual(diagnosed.findings.map(({ path, line, severity, receiver, operation }) =>
    ({ path, line, severity, receiver, operation })), [
    { path: java, line: 6, severity: 0, receiver: 'KafkaTemplate', operation: 'send' },
  ]);
  write('defect.json', diagnosed);
  write('suite.json', { id: 'team-review-smoke', reviewers: ['team'], cases: [
    { id: 'clean-label', base: fixtureBase, head: fixtureHead, defects: [] },
    { id: 'precommit-publication', base: fixtureBase, head: defectHead,
      defects: [{ id: 'precommit-send', severity: 0, evidence: 'The call executes inside the database transaction' }] },
  ] });
  write('grades.json', {
    [findingKey(diagnosed, diagnosed.findings[0], 0)]: {
      status: 'known', defect: 'precommit-send', evidence: 'The broker.send call is active at line 6 inside @Transactional',
    },
  });
  const both = output([...scoreArgs, join(scratch, 'capture.json'), join(scratch, 'defect.json')]);
  assert.equal(both.status, 0, both.stderr);
  const [graded] = JSON.parse(both.stdout).reports;
  assert.equal(graded.scoredCases, 2);
  assert.deepEqual(graded.recall, { numerator: 1, denominator: 1, value: 1 });
  assert.deepEqual(graded.precision, { numerator: 1, denominator: 1, value: 1 });
  const table = output([scorer, '--markdown', ...scoreArgs.slice(1), join(scratch, 'capture.json'), join(scratch, 'defect.json')]);
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /team \| 2\/2 \| 100\.0% \(1\/1\)/);
});
