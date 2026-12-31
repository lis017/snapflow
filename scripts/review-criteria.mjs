import { execFileSync, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const mainExtraction = 'backend/src/main/java/com/aiworkscheduler/extraction/';
const testExtraction = 'backend/src/test/java/com/aiworkscheduler/extraction/';

const rules = [{
  id: 'extraction-date-roles',
  paths: [
    ...['Draft.java', 'DraftDates.java', 'ScheduleEvidence.java', 'OpenAiExtraction.java', 'ExtractionController.java']
      .map(name => mainExtraction + name),
    ...['DateRoleReplayTests.java', 'DraftDatesTests.java', 'ExtractionContractTests.java']
      .map(name => testExtraction + name),
  ],
  criteria: 'Check that quoted source evidence supports the requested date role. Announcement alternatives and visit prohibitions must not become visit dates. Keep an explicit visit instruction after an announcement list and leave conflicting visit dates blank. Reproduce failures through the draft validation entry point.',
  test: 'DateRoleReplayTests',
}];

export function scopedReviewCriteria(changedPaths) {
  const changed = new Set(changedPaths);
  return rules.filter(rule => rule.paths.some(path => changed.has(path)))
    .map(({ id, criteria, test }) => ({ id, criteria, test }));
}

export function scopedReviewContext(changedPaths) {
  const scopedCriteria = scopedReviewCriteria(changedPaths);
  return scopedCriteria.length ? { scopedCriteria } : {};
}

function run(baseRef, headRef, planOnly, cwd) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  const commit = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  const base = commit(baseRef);
  const head = commit(headRef);
  // With rename detection off, both old and new paths appear as independent records.
  const changed = git('diff', '--no-renames', '--name-only', '-z', base, head, '--').split('\0').filter(Boolean);
  const criteria = scopedReviewCriteria(changed);
  console.log(JSON.stringify({ base, head, criteria }));
  if (planOnly || !criteria.length) return;

  const assertCandidate = () => {
    if (commit('HEAD') !== head || git('status', '--porcelain')) {
      throw new Error('Scoped acceptance requires the exact clean candidate checkout');
    }
  };
  assertCandidate();
  const args = ['--batch-mode', '--no-transfer-progress', '-Dtest=' + criteria.map(rule => rule.test).join(','),
    '-Dsurefire.failIfNoSpecifiedTests=true', 'clean', 'test'];
  const windows = process.platform === 'win32';
  const result = spawnSync(windows ? 'cmd.exe' : 'sh',
    windows ? ['/d', '/c', 'mvnw.cmd', ...args] : ['./mvnw', ...args],
    { cwd: join(cwd, 'backend'), stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  assertCandidate();
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base, head, mode, ...extra] = process.argv.slice(2);
  try {
    if (!base || !head || (mode !== undefined && mode !== '--plan') || extra.length) {
      throw new Error('Usage: node scripts/review-criteria.mjs BASE HEAD [--plan]');
    }
    run(base, head, mode === '--plan', process.cwd());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
