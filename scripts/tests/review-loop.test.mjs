import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acceptanceForCandidate, applyEdits, openReviewWorktree, readFindings, runReviewLoop } from '../review-loop.mjs';
import { reviewDecision } from '../review-severity.mjs';
import { postReviewAlert } from '../review-alert.mjs';
import { reviewPacket } from '../team-review.mjs';

function ownerRequests(request) {
  return async (path, ...args) => {
    if (path === '/repos/owner/repo') return { data: { owner: { id: 19, login: 'owner', type: 'User' } } };
    if (path === '/user') return { data: { id: 19 } };
    const result = await request(path, ...args);
    if (result.data?.head && !result.data.user) result.data = { ...result.data, user: { id: 19 } };
    return result;
  };
}

test('four defect levels use the most urgent finding and an empty report passes', () => {
  for (const severity of [0, 1, 2, 3]) {
    const findings = [{ severity: 3 }, { severity }];
    assert.equal(reviewDecision(findings).severity, severity);
    assert.equal(reviewDecision(findings).blocked, severity < 2);
  }
  const head = 'a'.repeat(40);
  assert.deepEqual(reviewDecision([]), { severity: null, label: '통과', blocked: false });
  assert.equal(reviewDecision([{ severity: 3 }]).label, '영향이 낮은 결함');
  const critical = [{ severity: 0 }];
  assert.equal(reviewPacket({ head }, { head, blocked: true, findings: critical }).severity, 0);
  const incomplete = reviewPacket({ head }, { head, blocked: false, findings: [] });
  assert.equal(incomplete.severity, null);
  assert.equal(incomplete.label, '검증 실패');
  assert.equal(incomplete.blocked, true);
});

test('the same evidenced issue must be endorsed by both bots for a person to be alerted', async () => {
  const initial = { head: 'current', tree: 'tree' };
  const issue = { id: 'date-contract', severity: 1, path: 'frontend/src/date.ts', line: 12 };
  const repair = () => assert.fail('A pending owner decision must not be fixed by guessing');
  const verify = () => assert.fail('A pending owner decision cannot pass');
  const review = (_, objection) => {
    if (objection) assert.equal(objection, 'Different requirement conflict');
    return { team: { findings: [] }, pr: { findings: [issue], humanDecision: issue } };
  };
  assert.deepEqual(await runReviewLoop({ initial, review, repair, verify, confirmHuman: (candidate, proposal) => {
    assert.deepEqual(candidate, initial);
    return { humanDecision: proposal };
  } }), { status: 'needs-human', head: 'current', repairs: 0, issue });
  let replies = 0;
  const disagree = await runReviewLoop({ initial, review, repair, verify, confirmHuman: () => {
    replies++;
    return { humanDecision: { ...issue, id: 'another-conflict' }, reason: 'Different requirement conflict' };
  } });
  assert.equal(disagree.status, 'needs-agreement');
  assert.equal(replies, 2);
  assert.equal((await runReviewLoop({ initial, repair, verify, review: () => ({
    team: { findings: [] }, pr: { findings: [], humanDecision: issue },
  }) })).status, 'invalid-human-decision');
});

test('the second bot can rebut an escalation and the first can withdraw it without notifying anyone', async () => {
  const issue = { id: 'date-contract', severity: 1, path: 'frontend/src/date.ts', line: 12 };
  const result = await runReviewLoop({
    initial: { head: 'candidate', tree: 'tree' },
    review: (_, objection) => ({ team: { findings: [] }, pr: objection === 'source confirms a single contract'
      ? { findings: [] } : { findings: [issue], humanDecision: issue } }),
    confirmHuman: () => ({ humanDecision: null, reason: 'source confirms a single contract' }),
    verify: () => true,
    repair: () => assert.fail('No source edit is needed'),
  });
  assert.equal(result.status, 'verified');
});

test('the GitHub alert posts once and skips a stale candidate', async () => {
  const spec = { repo: 'owner/repo', pr: 21, recipient: 'maintainer' };
  const issue = { id: 'date-contract', severity: 1, path: 'frontend/src/date.ts', line: 12,
    message: 'DB_PASSWORD=example-secret-value', impact: 'Date moves by one day', reproduction: 'Open at midnight @test' };
  const comments = [];
  let head = 'original';
  let body = 'reviewed requirements';
  const request = async (path, input, method) => {
    if (path === '/user') return { data: { id: 11 } };
    if (path === '/repos/owner/repo/pulls/21') return { data: { state: 'open', head: { sha: head }, body } };
    if (method === 'PATCH') { comments[0].body = input.body; return { data: comments[0] }; }
    if (input) comments.push({ id: 9, user: { id: 11 }, body: input.body });
    return { data: comments };
  };
  await assert.rejects(postReviewAlert(request, spec, 'original', 'unpublished-candidate', issue), /requires the reviewed candidate/);
  await postReviewAlert(request, spec, 'original', 'original', issue, undefined, true);
  await postReviewAlert(request, spec, 'original', 'original', issue, undefined, true);
  assert.match(comments[0].body, /후보의 자체 실행 결과/);
  assert.doesNotMatch(comments[0].body, /example-secret-value|DB_PASSWORD/);
  assert.doesNotMatch(comments[0].body, /Date moves by one day/);
  assert.doesNotMatch(comments[0].body, /Open at midnight|@test/);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /담당자 maintainer.*P1/);
  assert.match(comments[0].body, /original/);
  await postReviewAlert(request, spec, 'original', 'original', { ...issue, severity: 0 }, undefined, true);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /담당자 maintainer.*P0.*차단 결함 판단 요청/);
  body = 'edited requirements';
  await assert.rejects(postReviewAlert(request, spec, 'original', 'original', issue, pull => {
    if (pull.body !== 'reviewed requirements') throw new Error('owner alert evidence changed');
  }), /owner alert evidence changed/);
  await postReviewAlert(request, spec, 'original', 'original', issue);
  assert.equal(comments.length, 1);
  assert.doesNotMatch(comments[0].body, /@maintainer/);
  head = 'new-candidate';
  await assert.rejects(postReviewAlert(request, spec, 'original', 'original', issue), /has moved/);
  assert.equal(comments.length, 1);
});

test('a first-bot domain violation is fixed before publication and bot two sees the repaired PR', async () => {
  const before = { head: 'before', tree: 'one' };
  const after = { head: 'after', tree: 'two' };
  const policyFinding = { path: 'frontend/src/confirm.ts', line: 5, severity: 1 };
  const order = [];
  const rounds = [];
  const result = await runReviewLoop({
    initial: before,
    record: round => rounds.push(round),
    teamCheck: () => ({ findings: [], blocked: false }),
    verify: () => true,
    readProposal: () => ({ number: null, body: 'Keep the extracted suggestion unsaved until confirmation' }),
    policyReview(candidate, _, __, proposed) {
      assert.equal(proposed.body, 'Keep the extracted suggestion unsaved until confirmation');
      order.push('policy:' + candidate.head);
      return { findings: candidate === before ? [policyFinding] : [] };
    },
    repair(candidate, [finding]) {
      order.push('repair:' + candidate.head);
      assert.equal(finding.path, policyFinding.path);
      return after;
    },
    publish(candidate) {
      order.push('publish:' + candidate.head);
      return { candidate, pull: { number: 20 } };
    },
    review(candidate, _, team, pull) {
      order.push('pr:' + candidate.head);
      assert.equal(pull.number, 20);
      return { team, pr: { findings: [] } };
    },
  });
  assert.deepEqual(order, ['policy:before', 'repair:before', 'policy:after', 'publish:after', 'pr:after']);
  assert.deepEqual(rounds.map(({ stage, head }) => [stage, head]), [
    ['development', 'before'], ['repair', 'before'], ['development', 'after'],
    ['publication', 'after'], ['pull-request', 'after'],
  ]);
  assert.deepEqual(rounds[0].pr.findings, [policyFinding]);
  assert.equal(rounds[1].detectedBy, 'development');
  assert.equal(rounds[1].nextHead, result.head);
  assert.deepEqual(rounds[2].pr.findings, []);
  assert.equal(rounds[3].localHead, after.head);
  assert.deepEqual(rounds[4].pr.findings, []);
  assert.equal(result.status, 'verified');
});
test('both owner-decision reviewers receive the body for an already-published policy blocker', async () => {
  const issue = { id: 'requirement-change', severity: 1, path: 'frontend/src/confirm.ts', line: 5 };
  const initial = { head: 'published', tree: 'tree' };
  const currentPR = { number: 20, body: 'Acceptance criteria' };
  const result = await runReviewLoop({
    initial,
    teamCheck: () => ({ findings: [], blocked: false }),
    verify: () => true,
    readProposal: () => currentPR,
    policyReview(_, __, ___, pull) {
      assert.equal(pull, currentPR);
      return { findings: [issue], humanDecision: issue };
    },
    publish: () => assert.fail('A policy blocker cannot publish'),
    confirmHuman(_, __, ___, pull) {
      assert.equal(pull, currentPR);
      return { humanDecision: issue };
    },
  });
  assert.equal(result.status, 'needs-human');
});
test('both bots send only blockers to repair in severity order and review the new tree', async () => {
  const original = { head: 'before', tree: '1' };
  const fixed = { head: 'after', tree: '2' };
  for (const [teamSeverity, prSeverity] of [[0, 1], [1, 0], [2, 1], [1, 2], [2, 2], [3, 3]]) {
    const calls = [];
    const findings = severity => [{ severity }];
    const lowers = [teamSeverity, prSeverity].filter(value => value < 2).sort();
    const end = await runReviewLoop({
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

test('unresolved, out-of-scope and repeated repairs cannot pass; failed verification stays blocking', async () => {
  const initial = { head: 'initial', tree: 'initial' };
  const blocked = () => ({ team: { findings: [{ severity: 1 }] }, pr: { findings: [] } });
  const verify = () => assert.fail('Unresolved candidates must not pass to verification');
  for (const [repair, status, repairs] of [
    [() => initial, 'no-progress', 1],
    [() => null, 'repair-failed', 1],
    [(_, __, number) => ({ head: String(number), tree: String(number) }), 'repair-limit', 2],
    [(_, __, number) => number === 1 ? { head: 'changed', tree: 'changed' } : initial, 'no-progress', 2],
  ]) {
    const result = await runReviewLoop({ initial, review: blocked, verify, repair });
    assert.equal(result.status, status);
    assert.equal(result.repairs, repairs);
  }
  const clean = () => ({ team: { findings: [] }, pr: { findings: [] } });
  const result = await runReviewLoop({ initial, review: clean, verify: () => false, repair: () => assert.fail() });
  assert.equal(result.status, 'verification-failed');
});

test('reviewer must attach each finding to a changed file with concrete evidence', () => {
  const changed = new Set(['frontend/src/app.ts']);
  const finding = { id: 'timezone-boundary', severity: 1, path: 'frontend/src/app.ts', line: 7, message: 'wrong date',
    impact: 'the dialog displays the prior day', reproduction: 'open an event at UTC midnight' };
  assert.deepEqual(readFindings({ findings: [finding] }, changed), [finding]);
  assert.deepEqual(readFindings({ findings: [{ ...finding, line: '7' }] }, changed), [finding]);
  assert.throws(() => readFindings({ findings: [finding, finding] }, changed), /id/);
  assert.deepEqual(readFindings({ findings: [{ ...finding, severity: 3 }] }, changed), [{ ...finding, severity: 3 }]);
  for (const malformed of [null, {}, { findings: [null] }, ...[
    { path: 'README.md' }, { severity: 4 }, { line: 0 }, { reproduction: ' ' },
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
    assert.match(git(linked, 'show', fixed.head + ':' + source), /value = 2/);
    const evidence = 'c'.repeat(64);
    const published = worktree.materialize(fixed, evidence);
    assert.equal(worktree.publicationEvidence(published.head), evidence);
    assert.equal(published.tree, fixed.tree);
    worktree.acceptPublished(published);
    assert.equal(git(linked, 'rev-parse', 'HEAD'), published.head);
    assert.equal(worktree.current(), published.head);
    assert.equal(worktree.contains('f'.repeat(40), published.head), false);
    assert.equal(git(linked, 'status', '--porcelain'), '');
    const restarted = openReviewWorktree(linked, 'main');
    assert.equal(restarted.initial.head, published.head);
    assert.equal(restarted.initial.tree, fixed.tree);
    writeFileSync(join(linked, source), 'export const value = 3;\n');
    const second = worktree.materialize(worktree.snapshot());
    assert.equal(git(linked, 'rev-parse', second.head + '^'), published.head);
    assert.equal(worktree.contains(worktree.initial.head, second.head), true);
    worktree.acceptPublished(second);
    worktree.restoreRepairRoot(published, second.head);
    assert.equal(worktree.current(), second.head);
    worktree.restoreRepairRoot(published);
    assert.equal(worktree.current(), published.head);
    assert.equal(git(linked, 'status', '--porcelain'), '');
    writeFileSync(join(linked, 'README.md'), 'outside\n');
    assert.throws(() => worktree.snapshot(), /허용 범위/);
    writeFileSync(join(linked, 'README.md'), 'base\n');
    writeFileSync(join(linked, source), 'export const value = 4;\n');
    git(linked, 'add', '--', source);
    assert.throws(() => worktree.snapshot(), /허용 범위/);
    git(main, 'rm', 'README.md');
    git(main, 'commit', '-qm', 'Remove previously tracked file');
    const deletion = git(main, 'rev-parse', 'HEAD');
    assert.equal(worktree.preflight(deletion).passed, true);
    writeFileSync(join(main, source), 'export const value = 4;  \n');
    git(main, 'commit', '-qam', 'Add trailing whitespace');
    const whitespace = worktree.preflight(git(main, 'rev-parse', 'HEAD'));
    assert.equal(whitespace.passed, false);
    assert.match(whitespace.output, /trailing whitespace/);
    assert.equal(worktree.hasLocation(deletion, { path: 'README.md', line: 1 }), true);
    assert.equal(worktree.hasLocation(deletion, { path: 'README.md', line: 9 }), false);
    assert.equal(worktree.hasLocation(deletion, { path: 'absent.md', line: 1 }), false);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});

test('stage one repairs before publication and stage two reviews each published repair SHA', async () => {
  const calls = [];
  const result = await runReviewLoop({
    initial: { head: 'first', tree: 'first' },
    teamCheck(candidate) {
      calls.push('team:' + candidate.head);
      const blocked = candidate.head === 'first';
      return { blocked, findings: blocked ? [{ severity: 0 }] : [] };
    },
    verify(candidate) { calls.push('verify:' + candidate.head); return true; },
    publish(candidate) {
      calls.push('publish:' + candidate.head);
      return { candidate: { ...candidate, head: 'remote-' + candidate.head }, pull: { number: 8 } };
    },
    review(candidate, _, team, pull) {
      calls.push('peer:' + candidate.head);
      assert.equal(pull.number, 8);
      return { team, pr: { findings: candidate.head === 'remote-team-fix' ? [{ severity: 1 }] : [] } };
    },
    repair(_, blockers) {
      const head = blockers[0].bot + '-fix';
      calls.push(head);
      return { head, tree: head };
    },
  });
  assert.deepEqual(calls, [
    'team:first', 'team-fix', 'team:team-fix', 'verify:team-fix', 'publish:team-fix', 'peer:remote-team-fix',
    'pr-fix', 'team:pr-fix', 'verify:pr-fix', 'publish:pr-fix', 'peer:remote-pr-fix',
  ]);
  assert.deepEqual(result, { status: 'verified', head: 'remote-pr-fix', repairs: 2 });
});

test('independent review cannot approve a protected file without matched approval routing', async () => {
  const path = '.github/workflows/verify.yml';
  const issue = { id: 'sensitive-change', path, line: 1, severity: 1 };
  const flow = {
    initial: { head: 'head', tree: 'tree', sensitive: [path] },
    teamCheck: () => ({ blocked: false, findings: [] }),
    verify: () => true,
    publish: candidate => ({ candidate, pull: { number: 8 } }),
    repair: () => assert.fail('No edit expected'),
  };
  const review = pr => (_, __, team) => ({ team, pr });
  assert.equal((await runReviewLoop({ ...flow, review: review({ findings: [] }) })).status, 'needs-agreement');
  const wrongLevel = { ...issue, severity: 0, line: 2 };
  assert.equal((await runReviewLoop({ ...flow, review: review({ findings: [wrongLevel], humanDecision: wrongLevel }),
    confirmHuman: () => assert.fail('Routine authorization must identify the exact P1 location'),
  })).status, 'invalid-human-decision');
  assert.equal((await runReviewLoop({ ...flow, publish: undefined, review: review({ findings: [] }) })).status, 'needs-agreement');
  assert.equal((await runReviewLoop({ ...flow, publish: undefined, review: review({ findings: [issue], humanDecision: issue }),
    confirmHuman: () => ({ humanDecision: issue }),
  })).status, 'needs-human');
  assert.equal((await runReviewLoop({ ...flow, review: review({ findings: [issue], humanDecision: issue }),
    confirmHuman: () => ({ humanDecision: issue }),
  })).status, 'needs-human');
  assert.equal((await runReviewLoop({ ...flow, verify: () => false,
    review: () => assert.fail('A failed candidate cannot reach the PR bot'),
  })).status, 'verification-failed');
  assert.equal((await runReviewLoop({ ...flow, verify: () => false,
    diagnose: () => ({ findings: [issue], humanDecision: issue }),
    confirmHuman: () => assert.fail('A failed candidate cannot request routine sensitive-change approval'),
  })).status, 'verification-failed');
});

test('readiness waits for both workflows and never writes to a mutable target', async () => {
  const { checkMergeReadiness } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), base = 'b'.repeat(40), landed = 'c'.repeat(40), repo = 'owner/repo';
  let protectedFile = true;
  let mediumRisk = false;
  let independentEvidence = true;
  let moveDuringCI = false;
  let moveTargetDuringCI = false;
  let targetHead = base;
  let ready = false;
  let merged = false;
  let landedTree = 'same-verified-tree';
  let draft = false;
  let ciDraft;
  let draftBodyChangesDuringCI = false;
  let liveBody = 'reviewed acceptance';
  let reviewerId = 99;
  let removeReviewDuringCI = false;
  let remoteHead = head;
  let runBase = base;
  let evidenceMatches = false;
  let extraBodyRun = false;
  let latestState = 'success';
  let unknownFingerprint = false;
  let cancelledVerify = false;
  let failedSameBody = false;
  let submittedAt = '2026-01-01T00:00:00Z';
  let paginated = false;
  let updatedAt = '2026-01-02T00:00:00Z';
  const request = async (path, body) => {
    if (path === '/user') return { data: { id: 99 } };
    if (path.endsWith('/reviews/12')) return { data: { user: { id: reviewerId }, commit_id: head,
      state: 'COMMENTED', submitted_at: submittedAt,
      body: ['SnapFlow two-bot review', head, base, receipt.evidence].join('\n') } };
    if (path.includes('/git/commits/')) return { data: { tree: { sha: path.endsWith(landed) ? landedTree : 'same-verified-tree' } } };
    assert.equal(body, undefined, 'Readiness must never merge or rewrite GitHub branches');
    if (path.endsWith('/git/ref/heads/main')) return { data: { object: { sha: targetHead } } };
    if (path.includes('/files?')) return { data: protectedFile
      ? [{ filename: 'archive.yml', status: 'renamed', previous_filename: '.github/workflows/verify.yml' }]
      : [{ filename: mediumRisk ? 'frontend/src/app.ts' : 'README.md', status: 'modified' }] };
    if (path.endsWith('/jobs')) {
      assert.match(path, /\/attempts\/2\/jobs$/);
      if (removeReviewDuringCI) reviewerId = 123;
      if (moveDuringCI) remoteHead = 'd'.repeat(40);
      if (moveTargetDuringCI) targetHead = 'd'.repeat(40);
      if (draftBodyChangesDuringCI) liveBody += ' edited during CI';
      return { data: { jobs: [{ name: 'review', status: 'completed', conclusion: 'success',
      steps: unknownFingerprint && path.includes('/16/') ? [] : [{ conclusion: 'success',
        name: 'Reviewed PR body ' + (evidenceMatches && (path.includes('/15/') || path.includes('/17/')) ? receipt.evidence : 'other-body')
          + ' state ' + ((ciDraft ?? draft) ? 'draft' : 'ready') },
        ...(independentEvidence ? [{ name: 'Verify independent low-risk acceptance', conclusion: 'success' }] : [])] }] } };
    }
    if (paginated && path.includes('/actions/runs?') && path.endsWith('page=1')) return { data: { workflow_runs: [] }, more: true };
    if (path.includes('/actions/')) return { data: { workflow_runs: (ready ? [...(cancelledVerify ? ['cancelled-verify'] : []), 'verify', ...(extraBodyRun ? ['other'] : []), ...(failedSameBody ? ['failed-same-body'] : []), 'pr-review'] : ['verify']).map(name => ({
      id: name === 'cancelled-verify' ? 18 : name === 'other' ? 16 : name === 'failed-same-body' ? 17 : 15, run_attempt: 2, path: '.github/workflows/' + (name.includes('verify') ? 'verify' : 'pr-review') + '.yml', head_sha: head, head_branch: 'feat/demo',
      pull_requests: [{ number: 8, base: { ref: 'main', sha: runBase }, head: { sha: head } }], updated_at: '2026-01-01T00:00:00Z', status: name === 'other' && latestState === 'in_progress' ? 'in_progress' : 'completed',
      conclusion: name === 'cancelled-verify' ? 'cancelled' : name === 'other' ? latestState : name === 'failed-same-body' ? 'failure' : 'success',
    })) } };
    return { data: { number: 8, state: merged ? 'closed' : 'open', draft, node_id: 'draft-id', mergeable_state: draft ? 'draft' : 'clean', changed_files: 1, body: liveBody, title: 'Review demo',
      merged, merged_at: '2026-01-02T00:00:00Z', updated_at: updatedAt, merge_commit_sha: landed,
      head: { sha: remoteHead, ref: 'feat/demo', repo: { full_name: repo } },
      base: { sha: base, ref: 'main', repo: { full_name: repo } },
    } };
  };
  const { createHash } = await import('node:crypto');
  const receipt = { repo, pr: 8, base, head, review: 12, evidence: createHash('sha256').update(liveBody).digest('hex') };
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'owner-required');
  protectedFile = false;
  remoteHead = 'd'.repeat(40);
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'candidate-moved');
  remoteHead = head;
  liveBody = 'changed after receipt';
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'stale-review');
  liveBody = 'reviewed acceptance';
  reviewerId = 123;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'review-record-required');
  reviewerId = 99;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'checks-pending');
  ready = true;
  runBase = 'e'.repeat(40);
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'checks-pending');
  runBase = base;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'checks-pending');
  evidenceMatches = true;
  extraBodyRun = true;
  latestState = 'in_progress';
  unknownFingerprint = true;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'checks-pending');
  latestState = 'failure';
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'ci-evidence-missing');
  evidenceMatches = false;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'ci-evidence-missing');
  evidenceMatches = true;
  latestState = 'cancelled';
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'ci-evidence-missing');
  unknownFingerprint = false;
  latestState = 'failure';
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'checks-pending');
  extraBodyRun = false;
  latestState = 'success';
  failedSameBody = true;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'ci-failed');
  failedSameBody = false;
  paginated = true;
  cancelledVerify = true;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'ci-failed');
  cancelledVerify = false;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'ready-to-merge');
  removeReviewDuringCI = true;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'review-record-required');
  reviewerId = 99;
  removeReviewDuringCI = false;
  assert.deepEqual(await checkMergeReadiness(receipt, request), { status: 'ready-to-merge' });
  mediumRisk = true;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'human-review-required');
  mediumRisk = false;
  independentEvidence = false;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'independent-acceptance-missing');
  independentEvidence = true;
  moveDuringCI = true;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'candidate-moved');
  moveDuringCI = false;
  remoteHead = head;
  moveTargetDuringCI = true;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'candidate-moved');
  moveTargetDuringCI = false;
  targetHead = base;
  merged = true;
  evidenceMatches = false;
  liveBody = 'edited after the merge';
  reviewerId = 123;
  assert.deepEqual(await checkMergeReadiness({ ...receipt, confirmOnly: true }, request),
    { status: 'manual-merge-unverified', sha: landed });
  reviewerId = 99;
  assert.deepEqual(await checkMergeReadiness({ ...receipt, confirmOnly: true }, request),
    { status: 'manual-merge-unverified', sha: landed });
  evidenceMatches = true;
  assert.deepEqual(await checkMergeReadiness({ ...receipt, confirmOnly: true }, request),
    { status: 'manual-merge-unverified', sha: landed });
  liveBody = 'reviewed acceptance';
  assert.deepEqual(await checkMergeReadiness({ ...receipt, confirmOnly: true }, request),
    { status: 'manual-merge-observed', sha: landed, reviewedTreeMatches: true });
  updatedAt = '2026-01-02T00:10:00Z';
  assert.deepEqual(await checkMergeReadiness({ ...receipt, confirmOnly: true }, request),
    { status: 'manual-merge-unverified', sha: landed });
  updatedAt = '2026-01-02T00:00:00Z';
  submittedAt = '2026-01-02T00:00:00Z';
  assert.deepEqual(await checkMergeReadiness({ ...receipt, confirmOnly: true }, request),
    { status: 'manual-merge-timing-ambiguous', sha: landed });
  submittedAt = '2026-01-03T00:00:00Z';
  assert.deepEqual(await checkMergeReadiness({ ...receipt, confirmOnly: true }, request),
    { status: 'manual-merge-unverified', sha: landed });
  submittedAt = '2026-01-01T00:00:00Z';
  landedTree = 'different-tree';
  assert.deepEqual(await checkMergeReadiness({ ...receipt, confirmOnly: true }, request),
    { status: 'manual-merge-mismatch', sha: landed, reviewedTreeMatches: false });
  merged = false;
  draft = true;
  liveBody = 'reviewed draft\n<!-- snapflow-managed-draft -->';
  receipt.evidence = createHash('sha256').update(liveBody).digest('hex');
  protectedFile = true;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'owner-required');
  protectedFile = false;
  ready = false;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'checks-pending');
  assert.equal(draft, true);
  ready = true;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'draft-reviewed');
  assert.equal(draft, true);
  ciDraft = true;
  draft = false;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'checks-pending');
  ciDraft = undefined;
  draft = true;
  draftBodyChangesDuringCI = true;
  assert.equal((await checkMergeReadiness(receipt, request)).status, 'stale-review');
  assert.equal(draft, true);
});

test('a severe product decision outside protected files still needs two matching findings', async () => {
  const issue = { id: 'incompatible-contract', path: 'frontend/src/date.ts', line: 4, severity: 1 };
  let calls = 0;
  const result = await runReviewLoop({
    initial: { head: 'candidate', tree: 'tree' },
    review: () => ({ team: { findings: [] }, pr: { findings: [issue], humanDecision: issue } }),
    confirmHuman() { calls++; return { humanDecision: issue }; },
    verify: () => assert.fail('Owner decision is pending'),
    repair: () => assert.fail('An ambiguous contract cannot be guessed'),
  });
  assert.equal(result.status, 'needs-human');
  assert.equal(calls, 1);
});

test('build and dependency metadata require owner approval', async () => {
  const { isSensitive } = await import('../review-delivery.mjs');
  for (const path of ['build.gradle', 'backend/build.gradle.kts', 'settings.gradle.kts',
    'gradle/libs.versions.toml', 'backend/gradle/wrapper/gradle-wrapper.properties',
    'backend/.mvn/wrapper/maven-wrapper.properties', 'gradlew', 'gradlew.bat', 'backend/mvnw.cmd', 'gradle.properties', 'frontend/pnpm-lock.yaml', 'frontend/npm-shrinkwrap.json', 'pnpm-workspace.yaml', 'backend/pom.xml']) {
    assert.equal(isSensitive(path), true, path);
  }
  assert.equal(isSensitive('frontend/src/pages/Calendar.tsx'), false);
});

test('authentication source remains protected in mixed-purpose directories', async () => {
  const { isSensitive } = await import('../review-delivery.mjs');
  for (const path of [
    'backend/src/main/java/com/example/config/SecurityConfig.java',
    'backend/src/main/java/com/aiworkscheduler/account/AccountController.java',
    'backend/src/main/java/com/aiworkscheduler/account/TokenDigest.java',
    'frontend/src/lib/authClient.ts',
    'Jenkinsfile', 'render.yaml', 'fly.toml', 'deployment/app.tf',
  ]) {
    assert.equal(isSensitive(path), true, path);
  }
  assert.equal(isSensitive('frontend/src/AccountSettings.tsx'), false);
  assert.equal(isSensitive('backend/src/main/java/com/aiworkscheduler/schedule/ScheduleService.java'), false);
});
test('a new delivery resumes the matching branch or existing PR without rewriting either', async () => {
  const { openDelivery } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), base = 'b'.repeat(40), repo = 'owner/repo', branch = 'feat/resume';
  const body = [
    '## 2. 핵심 판단과 근거 (Decision & Trade-offs)', '- 동일 SHA 검증을 선택했다.',
    '## 4. 변경 사항과 전후 비교 (What & Before/After)', '- 합성 재현에서 전후를 비교했다.',
    '## 5. 검증과 사용자 재확인', '- 수용 검증: 통과', '- 재현: node --test',
  ].join('\n');
  let hasPull = false;
  let created = 0;
  const pull = { number: 24, state: 'open', body, base: { ref: 'main', sha: base, repo: { full_name: repo } },
    head: { ref: branch, sha: head, repo: { full_name: repo } } };
  const request = async (path, input) => {
    if (path.includes('/git/ref/heads/main')) return { data: { object: { sha: base } } };
    if (path.includes('/git/matching-refs')) return { data: [{ ref: 'refs/heads/' + branch, object: { sha: head } }] };
    if (path.includes('/pulls?')) return { data: hasPull ? [pull] : [] };
    if (path.endsWith('/pulls') && input) {
      assert.equal(input.draft, true);
      Object.assign(pull, { body: input.body, draft: input.draft });
      hasPull = true; created++; return { data: pull };
    }
    assert.ok(path.endsWith('/pulls/24'));
    return { data: pull };
  };
  const initial = { head, tree: 'tree' };
  const open = (pin = {}) => openDelivery({ repo, recipient: 'owner', branch, title: 'Resume', body },
    { base, initial }, base, { request: ownerRequests(request), pin, push: () => assert.fail('The exact candidate branch is already published') });
  const pin = {};
  const first = await open(pin);
  assert.deepEqual(await first.readProposal(), { number: null, body: body + '\n\n<!-- snapflow-managed-draft -->' });
  assert.equal((await first.publish(initial, { head, findings: [], blocked: false })).pull.number, 24);
  const alert = await first.alertHead(head);
  assert.equal(alert.head, head);
  assert.doesNotThrow(() => alert.assertEvidence(pull));
  assert.throws(() => alert.assertEvidence({ ...pull, head: { ...pull.head, sha: 'd'.repeat(40) } }),
    /target SHA changed/);
  assert.throws(() => alert.assertEvidence({ ...pull, base: { ...pull.base, sha: 'c'.repeat(40) } }),
    /target SHA changed/);
  const retry = await open();
  assert.equal((await retry.publish(initial, { head, findings: [], blocked: false })).pull.number, 24);
  assert.equal(created, 1);
  pull.body = body + '\nChanged acceptance criteria';
  pull.draft = false;
  await assert.rejects(retry.publish(initial, { head, findings: [], blocked: false }), /evidence changed before publication/);
  pull.body = null;
  await assert.rejects(retry.publish(initial, { head, findings: [], blocked: false }), /evidence changed before publication/);
  const reopened = await open();
  await assert.rejects(reopened.publish(initial, { head, findings: [], blocked: false }), /PR evidence incomplete/);
  pull.state = 'closed';
  hasPull = false;
  await assert.rejects(open(pin), /PR is closed or draft/);
  assert.equal(created, 1);
});

test('publishing a repair saves a clean local head before an ambiguous push result', async () => {
  const { openDelivery } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), next = 'b'.repeat(40), base = 'c'.repeat(40), repo = 'owner/repo', branch = 'feat/resume';
  const body = [
    '## 2. 핵심 판단과 근거 (Decision & Trade-offs)', '- 재시도 가능한 SHA를 선택했다.',
    '## 4. 변경 사항과 전후 비교 (What & Before/After)', '- 합성 재현에서 전후를 비교했다.',
    '## 5. 검증과 사용자 재확인', '- 수용 검증: 통과', '- 재현: node --test',
  ].join('\n');
  let remote = head;
  let local = head;
  const request = async path => path.includes('/matching-refs/')
    ? { data: [{ ref: 'refs/heads/' + branch, object: { sha: remote } }] }
    : path.includes('/git/ref/heads/main') ? { data: { object: { sha: base } } }
    : { data: { number: 24, state: 'open', body, base: { ref: 'main', sha: base, repo: { full_name: repo } },
      head: { ref: branch, sha: remote, repo: { full_name: repo } } } };
  const repair = { head: next, tree: 'fixed' };
  const scope = { base, initial: { head, tree: 'original' }, contains: () => true, materialize: () => repair,
    acceptPublished(value) { local = value.head; } };
  const spec = { repo, recipient: 'owner', pr: 24 };
  const first = await openDelivery(spec, scope, base, { request: ownerRequests(request), push() {
    assert.equal(local, next);
    remote = next;
    throw new Error('network timed out after write');
  } });
  const team = { head: next, findings: [], blocked: false };
  assert.equal((await first.publish(repair, team)).candidate.head, next);
  const retry = await openDelivery(spec, { ...scope, initial: repair }, base,
    { request: ownerRequests(request), push: () => assert.fail('The repair is already published') });
  assert.equal((await retry.publish(repair, team)).candidate.head, next);
  remote = head;
  const moved = await openDelivery(spec, scope, base, { request: ownerRequests(request), push() {
    remote = 'e'.repeat(40);
    throw new Error('stale lease');
  } });
  await assert.rejects(moved.publish(repair, team), /PR branch changed before its update/);
});

test('new delivery cannot change an existing branch without an eligible PR', async () => {
  const { openDelivery } = await import('../review-delivery.mjs');
  const previous = 'a'.repeat(40), head = 'b'.repeat(40), base = 'c'.repeat(40), repo = 'owner/repo', branch = 'feat/same-tree';
  const initial = { head, tree: 'same-tree' };
  const body = [
    '## 2. 핵심 판단과 근거 (Decision & Trade-offs)', '- 실제 커밋 SHA를 선택했다.',
    '## 4. 변경 사항과 전후 비교 (What & Before/After)', '- 합성 재현에서 전후를 비교했다.',
    '## 5. 검증과 사용자 재확인', '- 수용 검증: 통과', '- 재현: node --test',
  ].join('\n');
  let remote = previous;
  let remoteBody = body;
  let pushes = 0;
  const request = async (path, input) => {
    if (path.includes('/git/ref/heads/main')) return { data: { object: { sha: base } } };
    if (path.includes('/git/matching-refs')) return { data: [{ ref: 'refs/heads/' + branch, object: { sha: remote } }] };
    if (path.includes('/pulls?')) return { data: [] };
    if (input) { remoteBody = input.body; return { data: { number: 24, head: { sha: remote }, base: { sha: base } } }; }
    return { data: { number: 24, state: 'open', body: remoteBody, base: { ref: 'main', sha: base, repo: { full_name: repo } },
      head: { ref: branch, sha: remote, repo: { full_name: repo } } } };
  };
  const flow = await openDelivery({ repo, recipient: 'owner', branch, title: 'Resume', body },
    { initial, base, contains: (ancestor, descendant) => ancestor === previous && descendant === head,
      acceptPublished: candidate => assert.equal(candidate.head, head) },
    base, { request: ownerRequests(request), push(_, __, ___, published, expected) {
      assert.equal(expected, previous);
      remote = published;
      pushes++;
    } });
  await assert.rejects(flow.publish(initial, { head, findings: [], blocked: false }), /requires an eligible PR/);
  assert.equal(pushes, 0);
});

test('prepublication repair retains a newer base already merged into the local candidate', async () => {
  const { openDelivery } = await import('../review-delivery.mjs');
  const previous = 'a'.repeat(40), head = 'b'.repeat(40), base = 'c'.repeat(40), repo = 'owner/repo', branch = 'feat/current-base';
  const initial = { head, tree: 'base-included-tree' };
  const fixed = { head: 'd'.repeat(40), tree: 'fixed-tree' };
  const published = { ...fixed, head: 'e'.repeat(40) };
  const body = [
    '## 2. 핵심 판단과 근거 (Decision & Trade-offs)', '- 최신 기준의 조상을 유지하는 방식을 선택했다.',
    '## 4. 변경 사항과 전후 비교 (What & Before/After)', '- 합성 재현에서 전후를 비교했다.',
    '## 5. 검증과 사용자 재확인', '- 수용 검증: 통과', '- 재현: node --test',
  ].join('\n');
  let remote = previous;
  const request = async path => path.includes('/git/ref/heads/main') ? { data: { object: { sha: base } } }
    : { data: { number: 24, state: 'open', body, base: { ref: 'main', sha: base, repo: { full_name: repo } },
      head: { ref: branch, sha: remote, repo: { full_name: repo } } } };
  const flow = await openDelivery({ repo, recipient: 'owner', pr: 24 },
    { initial, base, contains: (ancestor, descendant) => ancestor === previous && [head, published.head].includes(descendant),
      materialize(candidate) { assert.equal(candidate, fixed); return published; },
      acceptPublished: candidate => assert.equal(candidate, published) },
    base, { request: ownerRequests(request), push(_, __, ___, commit, expected) { assert.equal(expected, previous); remote = commit; } });
  assert.equal((await flow.publish(fixed, { head: fixed.head, findings: [], blocked: false })).candidate.head, published.head);
});

test('production merge polling uses a saved receipt and surfaces blocked results', async () => {
  const { resumeMerge } = await import('../review-delivery.mjs');
  const receipt = { status: 'verified', head: 'head', evidence: 'evidence' };
  let attempts = 0;
  let waits = 0;
  const result = await resumeMerge(receipt, {
    attempts: 3,
    merge: async saved => {
      assert.equal(saved, receipt);
      attempts++;
      return { status: attempts === 2 ? 'merged' : 'ci-evidence-missing' };
    },
    delay: async interval => { assert.equal(interval, 15_000); waits++; },
  });
  assert.deepEqual(result, { status: 'merged' });
  assert.deepEqual([attempts, waits], [2, 1]);
  assert.deepEqual(await resumeMerge(receipt, {
    merge: async () => ({ status: 'ci-failed' }), delay: () => assert.fail('A failed check is terminal for this call'),
  }), { status: 'ci-failed' });
  await assert.rejects(resumeMerge({ status: 'needs-human' }), /verified two-bot/);
});

test('an evidence change between publishing and recording a review reruns the same delivery once', async () => {
  const { recheckEvidence, StaleEvidence } = await import('../review-delivery.mjs');
  let count = 0;
  assert.equal(await recheckEvidence(async () => {
    if (++count === 1) throw new StaleEvidence('PR evidence changed after review');
    return 'fresh-review';
  }), 'fresh-review');
  assert.equal(count, 2);
  count = 0;
  await assert.rejects(recheckEvidence(async () => {
    count++;
    throw new StaleEvidence('PR evidence is still changing');
  }), /still changing/);
  assert.equal(count, 2);
});

test('an evidence retry shares the original two-edit limit', async () => {
  const { recheckEvidence, StaleEvidence } = await import('../review-delivery.mjs');
  const budget = { repairs: 0 };
  let launches = 0;
  const result = await recheckEvidence(async () => {
    launches++;
    const run = await runReviewLoop({
      budget,
      initial: { head: 'published', tree: 'published' },
      review: candidate => ({ team: { findings: [] },
        pr: { findings: launches === 1 && candidate.head === 'repair-2' ? [] : [{ severity: 1 }] } }),
      verify: () => true,
      repair: (_, __, attempt) => ({ head: 'repair-' + attempt, tree: 'tree-' + attempt }),
    });
    if (launches === 1) throw new StaleEvidence('edited after two repairs');
    return run;
  });
  assert.equal(result.status, 'repair-limit');
  assert.equal(result.repairs, 2);
  assert.equal(launches, 2);
});

test('a reproducible prepublication failure is repaired before the PR is updated', async () => {
  const initial = { head: 'bad', tree: 'bad' };
  const fixed = { head: 'fixed', tree: 'fixed' };
  const team = { blocked: false, findings: [] };
  const calls = [];
  const result = await runReviewLoop({
    initial,
    teamCheck: () => team,
    verify: candidate => candidate === fixed,
    publish(candidate) {
      assert.equal(candidate, fixed);
      calls.push('publish');
      return { candidate, pull: { number: 8 } };
    },
    diagnose: () => ({ findings: [{ severity: 1, path: 'frontend/src/app.ts' }] }),
    review: () => ({ team, pr: { findings: [] } }),
    repair: () => { calls.push('repair'); return fixed; },
  });
  assert.deepEqual(calls, ['repair', 'publish']);
  assert.equal(result.status, 'verified');
});

test('a team blocker outside edit scope can reach independent owner confirmation', async () => {
  const issue = { id: 'protected-contract', severity: 0, path: 'backend/src/main/java/security/App.java', line: 8 };
  const published = { number: 8, body: 'The acceptance criteria for the published PR' };
  const result = await runReviewLoop({
    initial: { head: 'head', tree: 'tree', sensitive: [issue.path] },
    teamCheck: () => ({ blocked: true, findings: [issue] }),
    canRepair: () => false,
    publish: () => assert.fail('A failing team rule must not be published'),
    readPublished: head => { assert.equal(head, 'head'); return published; },
    diagnose: (_, __, ___, ____, evidence) => {
      assert.equal(evidence, published);
      return { findings: [issue], humanDecision: issue };
    },
    confirmHuman: (_, __, ___, evidence) => {
      assert.equal(evidence, published);
      return { humanDecision: issue };
    },
    repair: () => assert.fail('A protected source edit cannot be automatic'),
    review: () => assert.fail('The normal PR review has no published candidate'),
  });
  assert.equal(result.status, 'needs-human');
});

test('a non-main delivery is rejected before any GitHub requests', async () => {
  const { openDelivery } = await import('../review-delivery.mjs');
  const base = 'a'.repeat(40);
  await assert.rejects(openDelivery({ repo: 'owner/repo', recipient: 'owner', target: 'release' },
    { base }, base, { request: () => assert.fail('Unsupported target must fail before networking') }), /Invalid delivery/);
});

test('delivery distinguishes a base move during local verification from a transport failure', async () => {
  const { openDelivery, CandidateMoved } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), base = 'b'.repeat(40), repo = 'owner/repo';
  let currentBase = base;
  const body = [
    '## 2. 핵심 판단과 근거 (Decision & Trade-offs)', '- 최신 기준을 선택했다.',
    '## 4. 변경 사항과 전후 비교 (What & Before/After)', '- 합성 재현에서 전후를 비교했다.',
    '## 5. 검증과 사용자 재확인', '- 수용 검증: 통과', '- 재현: node --test',
  ].join('\n');
  const request = async path => path.includes('/git/ref/heads/main') ? { data: { object: { sha: currentBase } } }
    : { data: { number: 24, state: 'open', body, base: { ref: 'main', sha: base, repo: { full_name: repo } },
      head: { ref: 'feat/demo', sha: head, repo: { full_name: repo } } } };
  const initial = { head, tree: 'tree' };
  const flow = await openDelivery({ repo, recipient: 'owner', pr: 24 }, { base, initial }, base, { request: ownerRequests(request) });
  currentBase = 'c'.repeat(40);
  await assert.rejects(flow.publish(initial, { head, findings: [], blocked: false }), CandidateMoved);
});

test('a routine protected approval waits until separate confirmed defects are repaired', async () => {
  const issue = { id: 'sensitive-change', severity: 1, path: '.github/workflows/pr-review.yml', line: 1 };
  const bug = { ...issue, id: 'incorrect-required-check' };
  const initial = { head: 'first', tree: 'first', sensitive: [issue.path] };
  const fixed = { ...initial, head: 'fixed', tree: 'fixed' };
  const calls = [];
  const outcome = await runReviewLoop({
    initial, verify: () => true,
    review: candidate => ({
      team: { findings: [] },
      pr: { findings: candidate === initial ? [issue, bug] : [issue], humanDecision: issue },
    }),
    confirmHuman: candidate => {
      assert.equal(candidate, fixed);
      calls.push('confirm');
      return { humanDecision: issue };
    },
    repair: (_, blockers) => {
      assert.deepEqual(blockers, [{ ...bug, bot: 'pr' }]);
      calls.push('repair');
      return fixed;
    },
  });
  assert.equal(outcome.status, 'needs-human');
  assert.deepEqual(calls, ['repair', 'confirm']);
});

test('a body-only re-review cannot restore a remote commit that the maintainer rolled back', async () => {
  const { openDelivery, CandidateMoved } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), base = 'b'.repeat(40), repo = 'owner/repo';
  let remote = head;
  const initial = { head, tree: 'tree' };
  const request = async path => path.includes('/git/ref/heads/main') ? { data: { object: { sha: base } } }
    : { data: { number: 24, state: 'open', body: 'PR evidence', base: { ref: 'main', sha: base, repo: { full_name: repo } },
      head: { ref: 'feat/demo', sha: remote, repo: { full_name: repo } } } };
  const pin = {};
  const worktree = { base, initial, contains: () => assert.fail('Compare the pinned SHA before inspecting unfetched ancestry') };
  const spec = { repo, recipient: 'owner', pr: 24 };
  await openDelivery(spec, worktree, base, { request: ownerRequests(request), pin });
  remote = 'c'.repeat(40);
  await assert.rejects(openDelivery(spec, worktree, base,
    { request: ownerRequests(request), pin, push: () => assert.fail('A rolled-back PR must never be restored by a review retry') }), CandidateMoved);
});

test('owner-decision confirmation receives the exact published PR evidence', async () => {
  const issue = { id: 'conflicting-date-rule', severity: 1, path: 'frontend/src/page.ts', line: 5 };
  const initial = { head: 'head', tree: 'tree' };
  const team = { blocked: false, findings: [] };
  const pull = { number: 8, body: 'Both candidate dates must be preserved' };
  const result = await runReviewLoop({
    initial, teamCheck: () => team, verify: () => true,
    publish: candidate => ({ candidate, pull }),
    review: () => ({ team, pr: { findings: [issue], humanDecision: issue } }),
    confirmHuman: (candidate, proposed, findings, evidence) => {
      assert.equal(candidate, initial);
      assert.equal(proposed, issue);
      assert.deepEqual(findings, [issue]);
      assert.equal(evidence, pull);
      return { humanDecision: issue };
    },
  });
  assert.equal(result.status, 'needs-human');
});

test('multiple protected defects do not suppress independent confirmation of a genuine exception', async () => {
  const issue = { id: 'conflicting-approved-contract', severity: 1, path: '.github/workflows/verify.yml', line: 3 };
  const other = { id: 'deployment-approval', severity: 1, path: 'deploy/manifest.yml', line: 5 };
  const result = await runReviewLoop({
    initial: { head: 'head', tree: 'tree', sensitive: [issue.path, other.path] },
    review: () => ({ team: { findings: [] }, pr: { findings: [issue, other], humanDecision: issue } }),
    canRepair: () => false,
    confirmHuman: (_, proposal, findings) => {
      assert.deepEqual(findings, [issue, other]);
      return { humanDecision: proposal };
    },
    verify: () => true,
    repair: () => assert.fail('Protected defects cannot be edited automatically'),
  });
  assert.equal(result.status, 'needs-human');
  assert.equal(result.issue, issue);
});

test('a base move during a PR-branch push retains the candidate without approving it', async () => {
  const { openDelivery, CandidateMoved } = await import('../review-delivery.mjs');
  const oldHead = 'a'.repeat(40), head = 'b'.repeat(40), base = 'c'.repeat(40), repo = 'owner/repo';
  const initial = { head, tree: 'verified-tree' };
  const body = [
    '## 2. 핵심 판단과 근거 (Decision & Trade-offs)', '- 새 기준에서 다시 검수하는 방식을 선택했다.',
    '## 4. 변경 사항과 전후 비교 (What & Before/After)', '- 합성 재현에서 전후를 비교했다.',
    '## 5. 검증과 사용자 재확인', '- 수용 검증: 통과', '- 재현: node --test',
  ].join('\n');
  let remote = oldHead;
  let remoteBase = base;
  let writes = 0;
  const request = async (path, input) => {
    assert.equal(input, undefined, 'A moved base cannot receive a review or approval');
    if (path.includes('/git/ref/heads/main')) return { data: { object: { sha: remoteBase } } };
    return { data: { number: 24, state: 'open', body, base: { ref: 'main', sha: base, repo: { full_name: repo } },
      head: { ref: 'feat/demo', sha: remote, repo: { full_name: repo } } } };
  };
  const delivery = await openDelivery({ repo, recipient: 'owner', pr: 24 },
    { base, initial, contains: (ancestor, descendant) => ancestor === oldHead && descendant === head,
      acceptPublished: () => {} },
    base, { request: ownerRequests(request), push(_, __, ___, candidate) {
      writes++;
      remote = candidate;
      remoteBase = 'd'.repeat(40);
    } });
  await assert.rejects(delivery.publish(initial, { head, findings: [], blocked: false }), CandidateMoved);
  assert.equal(remote, head);
  assert.equal(writes, 1);
  await assert.rejects(delivery.receipt(head), CandidateMoved);
});

test('a new PR is not opened when main advances during the branch push', async () => {
  const { openDelivery, CandidateMoved } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), base = 'b'.repeat(40), repo = 'owner/repo';
  const initial = { head, tree: 'tree' };
  let remoteBase = base;
  const body = [
    '## 2. 핵심 판단과 근거 (Decision & Trade-offs)', '- 검수한 기준을 다시 확인하는 방식을 선택했다.',
    '## 4. 변경 사항과 전후 비교 (What & Before/After)', '- 합성 재현에서 전후를 비교했다.',
    '## 5. 검증과 사용자 재확인', '- 수용 검증: 통과', '- 재현: node --test',
  ].join('\n');
  const request = async (path, input) => {
    assert.equal(input, undefined, 'A stale main cannot receive a new pull request');
    return { data: path.includes('/git/ref/heads/main') ? { object: { sha: remoteBase } } : [] };
  };
  const delivery = await openDelivery({ repo, recipient: 'owner', branch: 'feat/test', title: 'Test', body },
    { base, initial, acceptPublished: () => {} }, base, { request: ownerRequests(request), push() { remoteBase = 'c'.repeat(40); } });
  await assert.rejects(delivery.publish(initial, { head, findings: [], blocked: false }), CandidateMoved);
});

test('an edit racing a repair push cannot approve the old evidence and is rebound after a fresh review', async () => {
  const { createHash } = await import('node:crypto');
  const { openDelivery, StaleEvidence } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), base = 'b'.repeat(40), repair = 'c'.repeat(40);
  const oldBinding = 'd'.repeat(40), newBinding = 'e'.repeat(40);
  const repo = 'owner/repo', branch = 'fix/race';
  const body = [
    '## 2. 핵심 판단과 근거 (Decision & Trade-offs)', '- 검수한 기준을 다시 확인하는 방식을 선택했다.',
    '## 4. 변경 사항과 전후 비교 (What & Before/After)', '- 합성 재현에서 전후를 비교했다.',
    '## 5. 검증과 사용자 재확인', '- 수용 검증: 통과', '- 재현: node --test',
  ].join('\n');
  let remote = head;
  let liveBody = body;
  let current = repair;
  const pin = {};
  const bound = new Map();
  const hash = value => createHash('sha256').update(value).digest('hex');
  const request = ownerRequests(async path => path.includes('/git/ref/heads/main')
    ? { data: { object: { sha: base } } }
    : { data: { number: 24, state: 'open', body: liveBody, base: { ref: 'main', sha: base, repo: { full_name: repo } },
      head: { ref: branch, sha: remote, repo: { full_name: repo } } } });
  const open = () => openDelivery({ repo, recipient: 'owner', pr: 24 }, {
    cwd: 'fixture', base, initial: { head: current }, contains: () => true, current: () => current,
    publicationEvidence: sha => bound.get(sha),
    materialize(candidate, evidence) {
      const sha = candidate.head === repair ? oldBinding : newBinding;
      bound.set(sha, evidence);
      return { ...candidate, head: sha };
    },
    acceptPublished(candidate) { current = candidate.head; },
  }, base, { request, pin, push(_, __, ___, next, previous) {
    assert.equal(remote, previous);
    remote = next;
    if (next === oldBinding) liveBody += '\n- 새 수용 조건';
  } });
  const first = await open();
  assert.equal((await first.readProposal()).body, body);
  await assert.rejects(first.publish({ head: repair, tree: 'fixed' },
    { head: repair, findings: [], blocked: false }), StaleEvidence);
  assert.equal(remote, oldBinding);
  assert.equal(bound.get(oldBinding), hash(body));
  assert.notEqual(bound.get(oldBinding), hash(liveBody));
  const second = await open();
  assert.equal(await second.alertHead(oldBinding), null);
  assert.equal((await second.alertHead(oldBinding, { blockingReport: true })).head, oldBinding);
  assert.equal((await second.readProposal()).body, liveBody);
  const next = await second.publish({ head: oldBinding, tree: 'fixed' },
    { head: oldBinding, findings: [], blocked: false });
  assert.equal(next.candidate.head, newBinding);
  assert.equal(next.candidate.tree, 'fixed');
  assert.equal(bound.get(newBinding), hash(liveBody));
  assert.equal((await second.alertHead(newBinding)).head, newBinding);
});

test('a changed branch cannot leave a new PR open at an unreviewed head', async () => {
  const { openDelivery, CandidateMoved } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), base = 'b'.repeat(40), moved = 'c'.repeat(40);
  const repo = 'owner/repo', branch = 'feat/test';
  const body = [
    '## 2. 핵심 판단과 근거 (Decision & Trade-offs)', '- 검수한 기준을 다시 확인하는 방식을 선택했다.',
    '## 4. 변경 사항과 전후 비교 (What & Before/After)', '- 합성 재현에서 전후를 비교했다.',
    '## 5. 검증과 사용자 재확인', '- 수용 검증: 통과', '- 재현: node --test',
  ].join('\n');
  let remote = head;
  const writes = [];
  const request = async (path, input, method) => {
    if (path.includes('/git/ref/heads/main')) return { data: { object: { sha: base } } };
    if (path.includes('/git/matching-refs')) return { data: [{ ref: 'refs/heads/' + branch, object: { sha: remote } }] };
    if (path.includes('/pulls?')) return { data: [] };
    writes.push({ path, input, method });
    return { data: { number: 24, head: { sha: moved }, base: { sha: base } } };
  };
  const delivery = await openDelivery({ repo, recipient: 'owner', branch, title: 'Test', body },
    { base, initial: { head } }, base, { request: ownerRequests(request) });
  const findings = { head, findings: [], blocked: false };
  remote = moved;
  await assert.rejects(delivery.publish({ head }, findings), CandidateMoved);
  assert.equal(writes.length, 0);
  remote = head;
  await assert.rejects(delivery.publish({ head }, findings), CandidateMoved);
  assert.deepEqual(writes.at(-1), { path: '/repos/owner/repo/pulls/24', input: { state: 'closed' }, method: 'PATCH' });
  assert.equal(delivery.number, undefined);
});
test('a PR created despite a lost response is reused only at the reviewed head', async () => {
  const { openDelivery, CandidateMoved } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), base = 'b'.repeat(40), repo = 'owner/repo', branch = 'feat/test';
  const body = [
    '## 2. 핵심 판단과 근거 (Decision & Trade-offs)', '- 최신 근거의 PR을 재사용한다.',
    '## 4. 변경 사항과 전후 비교 (What & Before/After)', '- 합성 재현에서 전후를 비교했다.',
    '## 5. 검증과 사용자 재확인', '- 수용 검증: 통과', '- 재현: node --test',
  ].join('\n');
  for (const actualHead of [head, 'c'.repeat(40)]) {
    let created = false;
    const pull = { number: 24, state: 'open', body,
      head: { sha: actualHead, ref: branch, repo: { full_name: repo } },
      base: { sha: base, ref: 'main', repo: { full_name: repo } } };
    const request = ownerRequests(async (path, input) => {
      if (path.endsWith('/git/ref/heads/main')) return { data: { object: { sha: base } } };
      if (path.includes('/git/matching-refs')) return { data: [{ ref: 'refs/heads/' + branch, object: { sha: head } }] };
      if (path.includes('/pulls?')) return { data: created ? [pull] : [] };
      if (path.endsWith('/pulls') && input) {
        assert.equal(created, false);
        Object.assign(pull, { body: input.body, draft: input.draft });
        created = true;
        throw new Error('GitHub response lost');
      }
      assert.equal(path, '/repos/owner/repo/pulls/24');
      assert.equal(input, undefined);
      return { data: pull };
    });
    const delivery = await openDelivery({ repo, recipient: 'owner', branch, title: 'Test', body },
      { base, initial: { head } }, base, { request });
    const result = delivery.publish({ head }, { head, findings: [], blocked: false });
    if (actualHead === head) assert.equal((await result).pull.number, 24);
    else await assert.rejects(result, CandidateMoved);
  }
});

test('a posted review cannot yield a verified receipt after main advances or its state cannot be confirmed', async () => {
  const { openDelivery, CandidateMoved } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), base = 'b'.repeat(40), repo = 'owner/repo';
  const initial = { head, tree: 'tree' };
  let remoteBase = base;
  let superseded = false;
  let unavailableAfterPosting = false;
  let lostResponse = false;
  let savedReview;
  const request = async (path, input, method) => {
    if (path.includes('/git/ref/heads/main')) {
      if (unavailableAfterPosting && remoteBase !== base) throw new Error('GitHub request failed (503)');
      return { data: { object: { sha: remoteBase } } };
    }
    if (method === 'PUT') {
      assert.match(path, /reviews\/12$/);
      assert.match(input.body, /효력을 잃었습니다/);
      superseded = true;
      return { data: { id: 12 } };
    }
    if (path.includes('/reviews?')) return { data: [savedReview] };
    if (input) {
      remoteBase = 'c'.repeat(40);
      savedReview = { id: 12, user: { id: 19 }, state: 'COMMENTED', commit_id: head, body: input.body };
      if (lostResponse) throw new Error('GitHub response lost');
      return { data: { id: 12 } };
    }
    return { data: { number: 24, state: 'open', body: 'Acceptance evidence',
      base: { ref: 'main', sha: base, repo: { full_name: repo } }, head: { ref: 'feat/test', sha: head, repo: { full_name: repo } } } };
  };
  const flow = await openDelivery({ repo, recipient: 'owner', pr: 24 }, { base, initial }, base, { request: ownerRequests(request) });
  await assert.rejects(flow.receipt(head), CandidateMoved);
  assert.equal(superseded, true);
  remoteBase = base;
  superseded = false;
  unavailableAfterPosting = true;
  await assert.rejects(flow.receipt(head), /503/);
  assert.equal(superseded, true);
  remoteBase = base;
  superseded = false;
  unavailableAfterPosting = false;
  lostResponse = true;
  await assert.rejects(flow.receipt(head), CandidateMoved);
  assert.equal(superseded, true);
});

test('overlapping Windows and direct alerts serialize their GitHub lookup and write', async t => {
  const { withOwnerAlertLock } = await import('../review-alert.mjs');
  const scratch = mkdtempSync(join(tmpdir(), 'review-alert-lock-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const lock = join(scratch, 'fixture.sqlite');
  const spec = { repo: 'owner/repo', pr: 24, recipient: 'owner' };
  const issue = { id: 'same-exception', severity: 1, path: '.github/workflows/verify.yml', line: 1 };
  const comments = [];
  let observations = 0;
  const request = async (path, payload) => {
    if (path === '/user') return { data: { id: 9 } };
    if (path.endsWith('/pulls/24')) return { data: { state: 'open', head: { sha: 'head' }, body: 'evidence' } };
    if (payload) comments.push({ id: 7, user: { id: 9 }, body: payload.body });
    else {
      observations++;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { data: comments };
  };
  const notify = () => withOwnerAlertLock(() => postReviewAlert(request, spec, 'head', 'head', issue), lock);
  await Promise.all([notify(), notify()]);
  assert.equal(observations, 2);
  assert.equal(comments.length, 1);
});

test('an alert made obsolete during the GitHub write is marked superseded', async () => {
  const spec = { repo: 'owner/repo', pr: 24, recipient: 'owner' };
  const issue = { id: 'owner-change', severity: 1, path: '.github/workflows/verify.yml', line: 1 };
  let head = 'old';
  let lastBody;
  const request = async (path, payload, method) => {
    if (path === '/user') return { data: { id: 9 } };
    if (path.endsWith('/pulls/24')) return { data: { state: 'open', head: { sha: head }, body: 'evidence' } };
    if (method === 'PATCH') { lastBody = payload.body; return { data: { id: 17, body: lastBody } }; }
    if (payload) { assert.doesNotMatch(payload.body, /@owner/); head = 'new'; return { data: { id: 17 } }; }
    return { data: [] };
  };
  await assert.rejects(postReviewAlert(request, spec, 'old', 'old', issue), /has moved/);
  assert.match(lastBody, /효력을 잃었습니다/);
  assert.doesNotMatch(lastBody, /@owner/);
});

test('an owner comment with a lost response is found and invalidated after the PR moves', async () => {
  const spec = { repo: 'owner/repo', pr: 21, recipient: 'owner' };
  const issue = { id: 'sensitive-change', severity: 1, path: 'scripts/review-alert.mjs', line: 1 };
  const comments = [];
  let head = 'current';
  const request = async (path, input, method) => {
    if (path === '/user') return { data: { id: 11 } };
    if (path.endsWith('/pulls/21')) return { data: { state: 'open', head: { sha: head }, body: 'body' } };
    if (method === 'PATCH') { comments[0].body = input.body; return { data: comments[0] }; }
    if (!input) return { data: comments };
    comments.push({ id: 9, user: { id: 11 }, body: input.body });
    head = 'other';
    throw new Error('Timeout');
  };
  await assert.rejects(postReviewAlert(request, spec, 'current', 'current', issue), /has moved/);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /효력을 잃었습니다/);
});

test('a failed evidence read after posting invalidates the owner request', async () => {
  const spec = { repo: 'owner/repo', pr: 24, recipient: 'owner' };
  const issue = { id: 'owner-change', severity: 1, path: '.github/workflows/verify.yml', line: 1 };
  let posted = false;
  let lastBody;
  const request = async (path, payload, method) => {
    if (path === '/user') return { data: { id: 9 } };
    if (path.endsWith('/pulls/24')) {
      if (posted) throw new Error('GitHub HTTP 503');
      return { data: { state: 'open', head: { sha: 'head' }, body: 'evidence' } };
    }
    if (method === 'PATCH') { lastBody = payload.body; return { data: { id: 17 } }; }
    if (payload) { posted = true; return { data: { id: 17 } }; }
    return { data: [] };
  };
  await assert.rejects(postReviewAlert(request, spec, 'head', 'head', issue), /503/);
  assert.equal(posted, true);
  assert.match(lastBody, /효력을 잃었습니다/);
  assert.doesNotMatch(lastBody, /담당자 판단이 필요/);
});

test('a matching prior owner record is rechecked before returning from deduplication', async () => {
  const spec = { repo: 'owner/repo', pr: 24, recipient: 'owner' };
  const issue = { id: 'decide', severity: 1, path: '.github/workflows/verify.yml', line: 1 };
  const comments = [];
  let evidence = 'reviewed';
  let changeDuringLookup = false;
  const request = async (path, input, method) => {
    if (path === '/user') return { data: { id: 1 } };
    if (path.endsWith('/pulls/24')) return { data: { state: 'open', head: { sha: 'head' }, body: evidence } };
    if (method === 'PATCH') { comments[0].body = input.body; return { data: comments[0] }; }
    if (input) {
      const comment = { id: 2, user: { id: 1 }, body: input.body };
      comments.push(comment);
      return { data: comment };
    }
    if (changeDuringLookup) evidence = 'new';
    return { data: comments };
  };
  await postReviewAlert(request, spec, 'head', 'head', issue);
  changeDuringLookup = true;
  await assert.rejects(postReviewAlert(request, spec, 'head', 'head', issue, pull => {
    if (pull.body !== 'reviewed') throw new Error('candidate evidence changed');
  }), /candidate evidence changed/);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /효력을 잃었습니다/);
});

test('same-repository PRs opened by collaborators cannot enter automatic delivery', async () => {
  const { openDelivery } = await import('../review-delivery.mjs');
  const head = 'a'.repeat(40), base = 'b'.repeat(40), repo = 'owner/repo';
  const request = ownerRequests(async path => path.includes('/git/ref/heads/main')
    ? { data: { object: { sha: base } } }
    : { data: { number: 24, state: 'open', user: { id: 29 }, head: { sha: head } } });
  await assert.rejects(openDelivery({ repo, recipient: 'owner', pr: 24 }, { base, initial: { head } }, base, { request }),
    /opened by the repository owner/);
});

test('two clean bots cannot override a broken link in the actual candidate commit', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'snapflow-independent-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Acceptance fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  const put = (path, value) => writeFileSync(join(cwd, path), value);
  put('README.md', '# SnapFlow\n\nRead the guide.\n');
  put('guide.md', '# Guide\n');
  put('a&amp;b.md', '# Literal filename\n');
  put('app.ts', 'export const limit = 5;\n');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  let base = git('rev-parse', 'HEAD');

  const run = async (firstBotFindings = []) => {
    git('add', '.');
    git('commit', '-qm', 'candidate');
    const head = git('rev-parse', 'HEAD');
    const tree = git('rev-parse', 'HEAD^{tree}');
    const stages = [];
    const result = await runReviewLoop({
      initial: { head, tree },
      teamCheck: () => ({ findings: [], blocked: false }),
      verify: () => true,
      policyReview: () => { stages.push('development'); return { findings: firstBotFindings }; },
      publish: async candidate => ({ candidate, pull: { number: 1 } }),
      review: async (_candidate, _objection, team) => {
        stages.push('pull-request');
        return { team, pr: { findings: [] } };
      },
      repair: () => assert.fail('No bot requested a repair'),
      acceptance: (candidate, findings) => acceptanceForCandidate(cwd, base, candidate, findings, {
        async assertPublished(published) {
          assert.equal(published, head);
          stages.push('remote-confirmed');
        },
      }),
    });
    assert.deepEqual(stages, ['development', 'pull-request', 'remote-confirmed']);
    return result.status;
  };

  put('README.md', '# SnapFlow\n\nRead [Guide](missing.md).\n');
  assert.equal(await run(), 'independent-acceptance-failed');
  put('README.md', '# SnapFlow\n\nRead [Guide](guide.md).\n');
  assert.equal(await run(), 'verified');
  put('README.md', '# SnapFlow\n\nUse the [Guide](guide.md).\n');
  assert.equal(await run([{ severity: 2 }]), 'human-review-required');
  put('README.md', '# SnapFlow\n\n[Guide][help]\n\n[help]: missing.md\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\n[Guide](guide.md#missing-heading)\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\nRead [Guide](guide.md/).\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\nRead [Guide](guide.md/.).\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '1.   Guide\n     =====\n\nPlain introduction.\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\n[Guide](a&amp;b.md)\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\nRead the guide.\rNew title\r=========\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\n___\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\n1.\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\nRead [**Guide**](guide.md).\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\n- ## Nested title\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\n![Guide](guide.md)\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\n[<img src="missing.png">](guide.md)\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\nSee https://example.invalid/guide\n');
  assert.equal(await run(), 'human-review-required');
  put('README.md', '# SnapFlow\n\nSee _https://example.invalid/guide_.\n');
  assert.equal(await run(), 'human-review-required');
  put('app.ts', 'export const limit = 6;\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', '# SnapFlow\n\n[Guide](\nguide.md\n)\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with an existing multiline link');
  base = git('rev-parse', 'HEAD');
  put('README.md', '# SnapFlow\n\n[Guide](\nmissing.md\n)\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', '# SnapFlow\n\n[Guide][user guide]\n\n[user\nguide]:\n  guide.md\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with an existing reference definition');
  base = git('rev-parse', 'HEAD');
  put('README.md', '# SnapFlow\n\n[Guide][user guide]\n\n[user\nguide]:\n  missing.md\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', '# SnapFlow\n\n<a\nhref="guide.md"\n>Guide</a>\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with an existing HTML link');
  base = git('rev-parse', 'HEAD');
  put('README.md', '# SnapFlow\n\n<a\nhref="missing.md"\n>Guide</a>\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', 'Intro\n\n    [Guide](missing.md)\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with link surrounded by code-block context');
  base = git('rev-parse', 'HEAD');
  put('README.md', 'Intro\n    [Guide](missing.md)\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', 'Examples\n\n' + '~~~sh\noriginal command\n~~~\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with a command inside a Markdown fence');
  base = git('rev-parse', 'HEAD');
  put('README.md', 'Examples\n\n' + '~~~sh\nchanged command\n~~~\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', 'Intro\n\n    example command\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with indented code');
  base = git('rev-parse', 'HEAD');
  put('README.md', 'Updated intro\n\n    example command\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', 'Intro\n\n  -     example command\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with code nested in an indented list');
  base = git('rev-parse', 'HEAD');
  put('README.md', 'Updated intro\n\n  -     example command\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', 'Read [Guide](missing%20guide.md).\n\nPlain introduction.\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with an existing unverifiable path');
  base = git('rev-parse', 'HEAD');
  put('README.md', 'Read [Guide](missing%20guide.md).\n\nUpdated introduction.\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', 'Intro\n\n    [Guide](guide.md)\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with a link formatted as indented code');
  base = git('rev-parse', 'HEAD');
  put('README.md', 'Updated intro\n\n    [Guide](guide.md)\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', '[Guide](guide.md) explains usage.\n\nPlain introduction.\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with a leading prose link');
  base = git('rev-parse', 'HEAD');
  put('README.md', '[Guide](guide.md) explains usage.\n\nUpdated introduction.\n');
  assert.equal(await run(), 'verified');

  put('README.md', 'Run ' + String.fromCharCode(96) + '\nnpm test\n' + String.fromCharCode(96) + ' locally.\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with inline code crossing lines');
  base = git('rev-parse', 'HEAD');
  put('README.md', 'Run ' + String.fromCharCode(96) + '\nnpm publish\n' + String.fromCharCode(96) + ' locally.\n');
  assert.equal(await run(), 'human-review-required');

  put('README.md', 'Intro\n\n$$\nx = 1\n$$\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture with a math block');
  base = git('rev-parse', 'HEAD');
  put('README.md', 'Intro\n\n$$\nx = 2\n$$\n');
  assert.equal(await run(), 'human-review-required');
});
