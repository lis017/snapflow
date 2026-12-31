import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { scopedReviewContext } from '../review-criteria.mjs';

const target = 'backend/src/main/java/com/aiworkscheduler/extraction/ScheduleEvidence.java';

test('only changed date contract paths contribute review instructions', () => {
  const unrelated = ['frontend/src/ExtractionForm.tsx',
    'backend/src/main/java/com/aiworkscheduler/extraction/BlogDrafts.java'];
  assert.deepEqual(scopedReviewContext(unrelated), {});
  const active = scopedReviewContext([target, ...unrelated, target]).scopedCriteria;
  assert.deepEqual(active.map(rule => [rule.id, rule.test]), [['extraction-date-roles', 'DateRoleReplayTests']]);
  assert.match(active[0].criteria, /prohibitions/);
});

test('the CI entry point skips unrelated changes and runs selected acceptance for the exact Git candidate', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'snapflow-scoped-review-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();
  const commit = message => {
    git('add', '--all');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const script = fileURLToPath(new URL('../review-criteria.mjs', import.meta.url));
  const review = (exitCode, base, head, ...args) => spawnSync(process.execPath, [script, base, head, ...args],
    { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, FIXTURE_EXIT: String(exitCode) } });

  git('init', '-q');
  mkdirSync(dirname(join(cwd, target)), { recursive: true });
  writeFileSync(join(cwd, target), 'original\n');
  writeFileSync(join(cwd, 'notes.md'), 'original\n');
  const windows = process.platform === 'win32';
  const wrapper = join(cwd, 'backend', windows ? 'mvnw.cmd' : 'mvnw');
  writeFileSync(wrapper, windows
    ? '@echo off\r\necho %*\r\nexit /b %FIXTURE_EXIT%\r\n'
    : 'echo "$*"\nexit "$FIXTURE_EXIT"\n');
  const base = commit('base');
  writeFileSync(join(cwd, 'notes.md'), 'unrelated change\n');
  const unrelatedHead = commit('unrelated');
  const skipped = review(0, base, unrelatedHead);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.deepEqual(JSON.parse(skipped.stdout).criteria, []);

  git('mv', target, 'backend/renamed.java');
  const relatedHead = commit('rename date contract');
  const plan = review(0, unrelatedHead, relatedHead, '--plan');
  assert.equal(plan.status, 0, plan.stderr);
  assert.equal(JSON.parse(plan.stdout).criteria[0].id, 'extraction-date-roles');

  const wrongCandidate = review(0, relatedHead, unrelatedHead);
  assert.equal(wrongCandidate.status, 1);
  assert.match(wrongCandidate.stderr, /exact clean candidate/);

  writeFileSync(join(cwd, 'notes.md'), 'uncommitted change\n');
  const dirty = review(0, unrelatedHead, relatedHead);
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /exact clean candidate/);
  git('restore', '--', 'notes.md');

  const failed = review(9, unrelatedHead, relatedHead);
  assert.equal(failed.status, 9, failed.stderr);
  assert.match(failed.stdout, /-Dtest=DateRoleReplayTests .*clean test/);
  const accepted = review(0, unrelatedHead, relatedHead);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /-Dtest=DateRoleReplayTests .*clean test/);
});
