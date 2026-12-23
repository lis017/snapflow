import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyEdits, openReviewWorktree, readFindings, runReviewLoop } from '../review-loop.mjs';
import { reviewDecision } from '../review-severity.mjs';
import { reviewPacket } from '../team-review.mjs';

test('four levels use the most urgent finding, with advice and pass both non-blocking', () => {
  for (const severity of [0, 1, 2, 3]) {
    const findings = severity === 3 ? [] : [{ severity: 2 }, { severity }];
    assert.equal(reviewDecision(findings).severity, severity);
    assert.equal(reviewDecision(findings).blocked, severity < 2);
  }
  const head = 'a'.repeat(40);
  assert.equal(reviewPacket({ head }, { head, blocked: true, severity: 0 }).severity, 0);
  assert.equal(reviewPacket({ head }, { head, blocked: false }).severity, 1);
});

test('both bots send only blockers to repair in severity order and review the new tree', () => {
  const original = { head: 'before', tree: '1' };
  const fixed = { head: 'after', tree: '2' };
  for (const [teamSeverity, prSeverity] of [[0, 1], [1, 0], [2, 1], [1, 2], [2, 2], [3, 3]]) {
    const calls = [];
    const findings = severity => severity === 3 ? [] : [{ severity }];
    const lowers = [teamSeverity, prSeverity].filter(value => value < 2).sort();
    const end = runReviewLoop({
      initial: original,
      review(candidate) {
        calls.push(`review:${candidate.head}`);
        return {
          team: { findings: findings(candidate === original ? teamSeverity : 3) },
          pr: { findings: findings(candidate === original ? prSeverity : 2) },
        };
      },
      repair(candidate, blockers, attempt) {
        calls.push('repair');
        assert.equal(candidate, original);
        assert.equal(attempt, 1);
        assert.deepEqual(blockers.map(row => row.severity), lowers);
        assert.deepEqual(new Set(blockers.map(row => row.bot)), new Set([
          ...(teamSeverity < 2 ? ['team'] : []), ...(prSeverity < 2 ? ['pr'] : []),
        ]));
        return fixed;
      },
      verify(candidate) { calls.push(`verify:${candidate.head}`); return true; },
    });
    if (lowers.length) {
      assert.deepEqual(calls, ['review:before', 'repair', 'review:after', 'verify:after']);
      assert.deepEqual(end, { status: 'verified', head: 'after', repairs: 1 });
    } else {
      assert.deepEqual(calls, ['review:before', 'verify:before']);
      assert.deepEqual(end, { status: 'verified', head: 'before', repairs: 0 });
    }
  }
});

test('unresolved, out-of-scope and repeated repairs cannot pass; failed verification stays blocking', () => {
  const initial = { head: 'initial', tree: 'initial' };
  const blocked = () => ({ team: { findings: [{ severity: 1 }] }, pr: { findings: [] } });
  const verify = () => assert.fail('Unresolved candidates must not pass to verification');
  for (const [repair, status, repairs] of [
    [() => initial, 'no-progress', 1],
    [() => null, 'repair-failed', 1],
    [(_, __, number) => ({ head: String(number), tree: String(number) }), 'repair-limit', 2],
    [(_, __, number) => number === 1 ? { head: 'changed', tree: 'changed' } : initial, 'no-progress', 2],
  ]) {
    const result = runReviewLoop({ initial, review: blocked, verify, repair });
    assert.equal(result.status, status);
    assert.equal(result.repairs, repairs);
  }
  const clean = () => ({ team: { findings: [] }, pr: { findings: [] } });
  const result = runReviewLoop({ initial, review: clean, verify: () => false, repair: () => assert.fail() });
  assert.equal(result.status, 'verification-failed');
});

test('reviewer must attach each finding to a changed file with concrete evidence', () => {
  const changed = new Set(['frontend/src/app.ts']);
  const finding = { severity: 1, path: 'frontend/src/app.ts', line: 7, message: 'wrong date',
    impact: 'the dialog displays the prior day', reproduction: 'open an event at UTC midnight' };
  assert.deepEqual(readFindings({ findings: [finding] }, changed), [finding]);
  assert.deepEqual(readFindings({ findings: [{ ...finding, line: '7' }] }, changed), [finding]);
  for (const malformed of [null, {}, { findings: [null] }, ...[
    { path: 'README.md' }, { severity: 3 }, { line: 0 }, { reproduction: ' ' },
  ].map(update => ({ findings: [{ ...finding, ...update }] }))]) {
    assert.throws(() => readFindings(malformed, changed), /유효한 판정|findings 배열/);
  }
});

test('AI can propose a unique source replacement only inside the reported files', () => {
  const path = 'frontend/src/interval.ts';
  const sources = new Map([[path, 'return start + days - 1;\n']]);
  const edit = { path, before: 'start + days - 1', after: 'start + days' };
  assert.equal(applyEdits(sources, { edits: [edit] }).get(path), 'return start + days;\n');
  assert.throws(() => applyEdits(sources, { edits: [{ ...edit, path: 'outside.ts' }] }), /허용 파일/);
  assert.throws(() => applyEdits(sources, { edits: [{ ...edit, before: 'x' }] }), /하나로 특정/);
  assert.throws(() => applyEdits(new Map([[path, 'same same']]), { edits: [{ ...edit, before: 'same' }] }), /하나로 특정/);
  assert.equal(sources.get(path), 'return start + days - 1;\n');
});

test('a linked worktree snapshots real repairs and refuses unrelated or staged changes', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'review-loop-test-'));
  const main = join(scratch, 'main');
  const linked = join(scratch, 'linked');
  mkdirSync(join(main, 'frontend', 'src'), { recursive: true });
  const source = 'frontend/src/app.ts';
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  try {
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'config', 'user.name', 'Review fixture');
    git(main, 'config', 'user.email', 'fixture@example.invalid');
    git(main, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(main, source), 'export const value = 0;\n');
    writeFileSync(join(main, 'README.md'), 'base\n');
    git(main, 'add', '--all');
    git(main, 'commit', '-qm', 'base');
    git(main, 'worktree', 'add', '-qb', 'candidate', linked);
    writeFileSync(join(linked, source), 'export const value = 1;\n');
    git(linked, 'commit', '-qam', 'candidate');
    assert.throws(() => openReviewWorktree(main, 'main'), /linked worktree/);
    const worktree = openReviewWorktree(linked, 'main');
    assert.deepEqual(worktree.editable, [source]);
    writeFileSync(join(linked, source), 'export const value = 2;\n');
    const fixed = worktree.snapshot();
    assert.notEqual(fixed.tree, worktree.initial.tree);
    worktree.assertCandidate(fixed);
    assert.throws(() => worktree.assertCandidate(worktree.initial), /후보 내용/);
    assert.equal(git(linked, 'rev-parse', 'HEAD'), worktree.initial.head);
    assert.match(git(linked, 'show', `${fixed.head}:${source}`), /value = 2/);
    writeFileSync(join(linked, 'README.md'), 'outside\n');
    assert.throws(() => worktree.snapshot(), /허용 범위/);
    writeFileSync(join(linked, 'README.md'), 'base\n');
    git(linked, 'add', '--', source);
    assert.throws(() => worktree.snapshot(), /허용 범위/);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
