import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { openReviewWorktree, reviewWithPolicy, runReviewLoop } from '../review-loop.mjs';
import { selectReviewRules } from '../review-policy.mjs';
import { reviewDecision } from '../review-severity.mjs';

const campaign = 'backend/src/main/java/com/aiworkscheduler/campaign/CampaignStore.java';
const extraction = 'backend/src/main/java/com/aiworkscheduler/extraction/DraftDates.java';
const reminder = 'backend/src/main/java/com/aiworkscheduler/reminder/ReminderJobs.java';
const changed = new Set([campaign, extraction, reminder]);
const stale = { id: 'loses-version-check', ruleId: 'campaign-stale-edit', severity: 1, path: campaign,
  line: 12, message: 'The update no longer checks the submitted version.',
  impact: 'An earlier edit can replace a later save.', reproduction: 'Submit two edits using the same loaded version.' };
const empty = { reviewed: true, humanDecision: null, findings: [] };
const response = finding => ({ ...empty, findings: [finding] });
function review(role, report, opts = {}) {
  return reviewWithPolicy({
    role, candidate: 'synthetic-head', base: 'synthetic-base', changed, diff: 'synthetic diff',
    context: { instructions: [], data: {} }, model: () => report, hasLocation: row => row.line <= 12, ...opts,
  });
}

test('the 47 policy rules have distinct IDs and existing evidence files', () => {
  const rules = selectReviewRules(['MVP-설계.md']);
  assert.equal(rules.length, 47);
  assert.equal(new Set(rules.map(rule => rule.id)).size, rules.length);
  for (const { id, check, maxSeverity, evidence } of rules) {
    assert.match(id, /^[a-z]+(?:-[a-z]+)*$/);
    assert.ok(check.trim().length > 25, id);
    assert.ok([0, 1, 2].includes(maxSeverity), id);
    assert.ok(existsSync(new URL('../../' + evidence, import.meta.url)), evidence);
  }
});

test('selects related domain rules and preserves shared-API and no-change coverage', () => {
  const ids = paths => selectReviewRules(paths).map(rule => rule.id);
  assert.deepEqual(ids([]), []);
  assert.ok(ids([campaign]).includes('reminder-reschedule-atomicity'));
  assert.ok(ids([campaign]).includes('server-owner'));
  assert.ok(!ids([campaign]).includes('relative-anchor'));
  assert.ok(ids([extraction]).includes('relative-anchor'));
  assert.ok(ids(['frontend/src/api.ts']).includes('draft-confirmation'));
  assert.ok(ids(['ops-search/src/main/java/example.java']).includes('ops-event-contract'));
  const producer = reminder.replace('ReminderJobs.java', 'ReminderEventRelay.java');
  assert.ok(ids([producer]).includes('ops-event-contract'));
  assert.ok(!ids([producer]).includes('pwa-private-cache'));
  assert.ok(!ids(['docs/report.md']).includes('campaign-stale-edit'));
});

test('both real prompt entry points receive identical selected policy and use separate roles', () => {
  const seen = [];
  for (const role of ['team', 'pr']) {
    const report = review(role, empty, { model: ({ prompt, schema }) => {
      const body = JSON.parse(prompt.split('\n').at(-1));
      seen.push(body.reviewRules);
      assert.ok(schema.properties.findings.items.required.includes('ruleId'));
      assert.match(prompt, role === 'team' ? /pre-publication team reviewer/ : /independent PR reviewer/);
      return empty;
    } });
    assert.ok(report.policyRules.includes('campaign-stale-edit'));
    assert.ok(report.policyRules.includes('relative-anchor'));
    assert.ok(report.policyRules.includes('reminder-provider-replay'));
    assert.equal(reviewDecision(report.findings).severity, 3);
  }
  assert.deepEqual(seen[0], seen[1]);
});

test('accepts evidenced domain findings and retains uncertainty as non-blocking', () => {
  const mandatory = review('team', response(stale));
  assert.equal(mandatory.findings[0].ruleId, 'campaign-stale-edit');
  assert.equal(reviewDecision(mandatory.findings).blocked, true);
  const advisory = review('pr', response({ ...stale, severity: 2 }));
  assert.equal(reviewDecision(advisory.findings).severity, 2);
  assert.equal(reviewDecision(advisory.findings).blocked, false);
  assert.equal(review('pr', response({ ...stale, ruleId: null })).findings.length, 1);
});

test('fails closed on missing evidence, wrong policy scope, severity inflation and incomplete review', () => {
  for (const finding of [
    { ...stale, ruleId: null },
    { ...stale, ruleId: 'invented-rule' },
    { ...stale, ruleId: 'ops-source-of-truth' },
    { ...stale, ruleId: 'relative-anchor', path: campaign },
    { ...stale, severity: 0 },
    { ...stale, reproduction: '' },
    { ...stale, line: 13 },
  ]) assert.throws(() => review('team', response(finding)));
  assert.throws(() => review('pr', { ...empty, reviewed: false }), /did not complete/);
  assert.throws(() => review('team', { ...empty, humanDecision: stale }), /cannot request owner approval/);
  const context = { instructions: [], data: { pull: { number: 1, head: 'synthetic-head' } } };
  const decision = { id: stale.id, severity: stale.severity, path: stale.path, line: stale.line };
  assert.deepEqual(review('team', { ...response(stale), humanDecision: decision }, { context }).humanDecision, decision);
  assert.throws(() => review('team', { ...response(stale), humanDecision: decision },
    { context: { instructions: [], data: { pull: { number: 1, head: 'older-head' } } } }), /cannot request owner approval/);
  assert.throws(() => review('team', { ...response(stale), humanDecision: { ...decision, id: 'sensitive-change' } },
    { context }), /cannot request owner approval/);
});

test('pre-PR domain blocker must be repaired before publication and an independent second finding reopens repair', async () => {
  const events = [];
  const reports = [];
  const stages = [
    { head: 'old', tree: 'a' }, { head: 'version-fixed', tree: 'b' }, { head: 'confirmed-date', tree: 'c' },
  ];
  const blankDate = { ...stale, id: 'guessed-relative-date', ruleId: 'relative-anchor', path: extraction };
  const result = await runReviewLoop({
    initial: stages[0],
    teamCheck: () => ({ findings: [] }),
    readProposal() {
      events.push('proposal');
      return { number: null, body: 'Preserve stale edit checks and confirmed dates.' };
    },
    policyReview(candidate, objection, team, pull) {
      assert.equal(pull.number, null);
      assert.match(pull.body, /stale edit/);
      events.push('policy:' + candidate.head);
      return review('team', candidate === stages[0] ? response(stale) : empty);
    },
    publish(candidate) {
      events.push('publish:' + candidate.head);
      return { candidate, pull: { number: 1 } };
    },
    verify: () => true,
    review(candidate, objection, team, pull) {
      assert.equal(pull.number, 1);
      events.push('pr:' + candidate.head);
      const pr = review('pr', candidate === stages[1] ? response(blankDate) : empty);
      return { team, pr };
    },
    repair(candidate, blockers, attempt) {
      assert.equal(blockers[0].ruleId, attempt === 1 ? stale.ruleId : blankDate.ruleId);
      return stages[attempt];
    },
    record: report => reports.push(report),
  });
  assert.deepEqual(events, ['proposal', 'policy:old', 'proposal', 'policy:version-fixed', 'publish:version-fixed',
    'pr:version-fixed', 'proposal', 'policy:confirmed-date', 'publish:confirmed-date', 'pr:confirmed-date']);
  const development = reports.find(row => row.stage === 'development' && row.head === 'version-fixed');
  assert.ok(development?.pr.policyRules.includes('campaign-stale-edit'));
  assert.ok(reports.some(row => row.stage === 'publication' && row.localHead === 'version-fixed' && row.head === 'version-fixed'));
  assert.ok(reports.some(row => row.stage === 'pull-request' && row.head === 'confirmed-date'));
  assert.deepEqual(result, { status: 'verified', head: 'confirmed-date', repairs: 2 });
});

test('Git rename and file-to-directory changes preserve removed source locations', () => {
  const home = mkdtempSync(join(tmpdir(), 'snapflow-policy-test-'));
  const repo = join(home, 'repo');
  const workspace = join(home, 'candidate');
  mkdirSync(repo);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (root, path) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), 'class ReviewFixture {\n}\n');
  };
  try {
    git(repo, 'init');
    git(repo, 'config', 'user.email', 'review-fixture@example.test');
    git(repo, 'config', 'user.name', 'Review Fixture');
    git(repo, 'config', 'commit.gpgsign', 'false');
    write(repo, extraction);
    const replaced = 'review-source.txt';
    writeFileSync(join(repo, replaced), 'source line\n'.repeat(8));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'base');
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'worktree', 'add', '--detach', workspace, base);
    write(workspace, reminder);
    git(workspace, 'rm', extraction, replaced);
    write(workspace, replaced + '/child.txt');
    git(workspace, 'add', '-A');
    git(workspace, 'commit', '-m', 'move fixture');
    const worktree = openReviewWorktree(workspace, base);
    const ids = selectReviewRules(worktree.changed(worktree.initial.head)).map(rule => rule.id);
    assert.ok(ids.includes('relative-anchor'));
    assert.ok(ids.includes('reminder-worker-claim'));
    const rulePaths = worktree.rulePathsFor(worktree.initial.head);
    assert.deepEqual(rulePaths(reminder), [reminder, extraction]);
    assert.equal(review('team', response({ ...stale, path: reminder, ruleId: 'relative-anchor' }), { rulePaths })
      .findings[0].ruleId, 'relative-anchor');
    assert.deepEqual(worktree.editable, [reminder]);
    assert.equal(worktree.hasLocation(worktree.initial.head, { path: extraction, line: 2 }), true);
    assert.equal(worktree.hasLocation(worktree.initial.head, { path: extraction, line: 3 }), false);
    assert.equal(worktree.hasLocation(worktree.initial.head, { path: replaced, line: 8 }), true);
    assert.equal(worktree.hasLocation(worktree.initial.head, { path: replaced, line: 9 }), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
