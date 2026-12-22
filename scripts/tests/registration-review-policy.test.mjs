import assert from 'node:assert/strict';
import test from 'node:test';
import { checkReceipt, criteria, editorOnly, nameAutocompleteTicket, reviewEvidence } from '../registration-review-policy.mjs';

const ids = criteria.map(item => item.id);
const results = {
  status: 'passed',
  stages: [{ name: 'common-checks', passed: true }, { name: 'browser-registration', passed: true }],
  checks: ids.map(id => 'PASS ' + id),
  startedChecks: ids,
};

test('a successful process alone cannot substitute for the complete acceptance contract', () => {
  assert.equal(reviewEvidence(results, 0).decision, 'ready');
  assert.equal(reviewEvidence({ ...results, startedChecks: ids.slice(0, 4) }, 0).decision, 'reverify');
  assert.equal(reviewEvidence({ ...results, startedChecks: ids.toReversed() }, 0).decision, 'reverify');
  assert.equal(reviewEvidence({ ...results, stages: results.stages.slice(1) }, 0).decision, 'reverify');
});

test('the requested ticket cannot be accepted on generic registration checks alone', () => {
  assert.equal(reviewEvidence(results, 0, nameAutocompleteTicket).decision, 'reverify');
  const ticketPassed = { ...results, ticketCheck: 'passed' };
  assert.equal(reviewEvidence(ticketPassed, 0, nameAutocompleteTicket).decision, 'ready');
  const snapshot = { base: 'base', fingerprint: 'candidate', outside: [], ticket: nameAutocompleteTicket };
  const receipt = { version: 1, ...snapshot, ...reviewEvidence(ticketPassed, 0, nameAutocompleteTicket) };
  assert.equal(checkReceipt(receipt, snapshot).decision, 'reverify');
  assert.equal(checkReceipt({ ...receipt, ticketEvidence: { status: 'passed' } }, snapshot).decision, 'ready');
});

test('a failed business check retains earlier passes and identifies unexecuted checks', () => {
  const failure = {
    ...results, status: 'failed', checks: results.checks.slice(0, 1), startedChecks: ids.slice(0, 2),
    stages: [results.stages[0], { name: 'browser-registration', passed: false }],
  };
  const outcome = reviewEvidence(failure, 1);
  assert.equal(outcome.decision, 'repair');
  assert.deepEqual(outcome.evidence.map(row => row.status), ['passed', 'failed', 'not_run', 'not_run', 'not_run']);
  assert.equal(reviewEvidence({ ...failure, startedChecks: [] }, 1).decision, 'reverify');
});

test('a changed revision cannot reuse a green report', () => {
  const input = { base: 'base-a', fingerprint: 'fingerprint-a', outside: [] };
  const receipt = { version: 1, ...input, ...reviewEvidence(results, 0) };
  assert.equal(checkReceipt(receipt, input).decision, 'ready');
  assert.equal(checkReceipt(receipt, { ...input, fingerprint: 'fingerprint-b' }).decision, 'reverify');
  assert.equal(checkReceipt(receipt, { ...input, base: 'base-b' }).decision, 'reverify');
  assert.equal(checkReceipt({ ...receipt, evidence: [] }, input).decision, 'reverify');
  assert.equal(checkReceipt(receipt, { ...input, outside: ['frontend/src/EmailReminderSettings.tsx'] }).decision, 'reverify');
});

test('a hunk outside the editor requires separate review even in the same file', () => {
  const source = 'import x;\nfunction CampaignForm() {\n  editor();\n}\nexport function Dashboard() {}\n';
  assert.equal(editorOnly(source, '@@ -3 +3 @@\n'), true);
  assert.equal(editorOnly(source, '@@ -1 +1 @@\n'), false);
  assert.equal(editorOnly(source, '@@ -3,2 +3,2 @@\n'), false);
  assert.equal(editorOnly(source, '@@ -3 +3 @@\n@@ -5 +5 @@\n'), false);
});
