import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkPublicDocs, fromEvent, labSuites, select } from './verification-impact.mjs';

const incident = 'scripts/ops-incident/exercise.mjs';
const trace = 'scripts/benchmarks/otel-retention/fixture.mjs';
const open = 'ops-opensearch/coordinator.yml';
const elastic = 'scripts/benchmarks/es-replay/replay.mjs';
const order = ['incident', 'otel', 'opensearch', 'elastic'];
const scenarios = [
  ['measurement-doc', ['docs/measurements/result.md'], []],
  ['measurement-log', ['docs/measurements/evidence/log.jsonl'], []],
  ['incident-change', [incident], ['incident']],
  ['trace-change', [trace], ['otel']],
  ['opensearch-change', [open], ['opensearch']],
  ['opensearch-entrypoint', ['scripts/benchmarks/opensearch-rollover.mjs'], ['opensearch']],
  ['elastic-change', [elastic], ['elastic']],
  ['two-independent-changes', [elastic, incident], ['incident', 'elastic']],
  ['all-independent-labs', [incident, trace, open, elastic], order],
  ['frontend-change', ['frontend/src/Dashboard.tsx'], order, true],
  ['shared-backend', ['backend/pom.xml', elastic], order, true],
  ['changed-workflow', ['.github/workflows/verify.yml'], order, true],
  ['unknown-path', ['scripts/ops-incidents/other.mjs'], order, true],
  ['unclassified-doc-artifact', ['docs/measurements/test.mjs'], order, true],
  ['empty-diff', [], order, true],
  ['unreadable-path', ['scripts/ops-incident/' + String.fromCharCode(65533)], order, true],
];

test('only registered paths are narrowed, all required labs are selected', () => {
  assert.deepEqual(labSuites, order);
  let selectedBefore = 0;
  let selectedAfter = 0;
  let omittedRequired = 0;
  for (const [name, paths, expected, reviewExpected = false] of scenarios) {
    const { suites: result, registration } = select(paths);
    selectedBefore += order.length;
    selectedAfter += result.length;
    omittedRequired += expected.filter(suite => !result.includes(suite)).length;
    assert.deepEqual(result, expected, name);
    assert.equal(registration, reviewExpected, name);
  }
  console.log(JSON.stringify({ case: 'path-matrix', cases: scenarios.length, selectedBefore,
    selectedAfter, omittedRequired }));
});

test('actual Git rename and deletion ranges and unavailable CI bases', () => {
  const repo = mkdtempSync(join(tmpdir(), 'snapflow-impact-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const write = (path, body) => {
      const file = join(repo, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body);
    };
    const commit = message => {
      git('add', '-A');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgsign=false', 'commit', '-m', message);
      return git('rev-parse', 'HEAD');
    };
    git('init', '--object-format=sha1');
    write(incident, 'single file for detected rename\n');
    write(trace, 'trace fixture to delete\n');
    const base = commit('base');
    git('branch', 'target');
    write(elastic, 'single file for detected rename\n');
    rmSync(join(repo, incident));
    const renamed = commit('move to elastic');
    assert.deepEqual(fromEvent('push', { before: base }, repo).suites, ['incident', 'elastic']);
    rmSync(join(repo, trace));
    const deleted = commit('delete trace fixture');
    assert.deepEqual(fromEvent('push', { before: renamed }, repo).suites, ['otel']);
    git('checkout', 'target');
    write('backend/pom.xml', 'unmerged target-only change');
    const target = commit('advance target');
    git('checkout', '--detach', deleted);
    assert.deepEqual(fromEvent('pull_request', { pull_request: { base: { sha: target } } }, repo)
      .suites, ['incident', 'otel', 'elastic']);
    assert.deepEqual(fromEvent('push', { before: 'b'.repeat(40) }, repo).suites, order);
    assert.deepEqual(fromEvent('push', { before: '0'.repeat(40) }, repo).suites, order);
    assert.deepEqual(fromEvent('workflow_dispatch', {}, repo).suites, order);

    const eventPath = join(repo, 'event.json');
    const output = join(repo, 'outputs.env');
    const script = new URL('./verification-impact.mjs', import.meta.url);
    writeFileSync(eventPath, JSON.stringify({ before: renamed }));
    execFileSync(process.execPath, [fileURLToPath(script)], { cwd: repo,
      env: { ...process.env, GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: output } });
    assert.equal(readFileSync(output, 'utf8'),
      'incident=false\notel=true\nopensearch=false\nelastic=false\nregistration=false\npublic_docs=false\n');
    console.log(JSON.stringify({ case: 'git-events-and-outputs', assertionsPassed: 7 }));

    write('README.md', '# Initial documentation\n');
    const added = commit('add README');
    assert.equal(fromEvent('push', { before: deleted }, repo).publicDocs, undefined);
    const document = '# Public project\n[Measurement](<proof area/report.md#case>)\n'
      + '[Repository directory](proof%20area/)\n[Section](#public-project) [External](https://example.invalid)\n'
      + '```md\n[Code sample](nonexistent.md)\n```\n';
    write('proof area/report.md', '# Case\n');
    const linkedBase = commit('add measurement file');
    write('README.md', document);
    const edited = commit('edit README');
    const narrowed = fromEvent('push', { before: linkedBase }, repo);
    assert.deepEqual(narrowed.publicDocs, { base: linkedBase, head: edited, paths: ['README.md'] });
    assert.deepEqual(narrowed.suites, []);
    assert.equal(narrowed.registration, false);
    assert.equal(checkPublicDocs(narrowed.publicDocs, repo), 2);
    assert.equal(checkPublicDocs(fromEvent('pull_request', { pull_request: { base: { sha: linkedBase } } }, repo)
      .publicDocs, repo), 2);
    assert.equal(fromEvent('pull_request', { pull_request: { base: { sha: target } } }, repo).publicDocs, undefined);

    write('README.md', document + '[Missing file](missing.md)\n');
    const broken = commit('add broken repository link');
    assert.throws(() => checkPublicDocs(fromEvent('push', { before: edited }, repo).publicDocs, repo), /untracked inline link/);

    write('README.md', document + 'Trailing whitespace  \n');
    const malformed = commit('add trailing whitespace');
    assert.throws(() => checkPublicDocs(fromEvent('push', { before: broken }, repo).publicDocs, repo), /Git command failed: diff/);
    write('README.md', document);
    write('backend/pom.xml', 'app configuration change\n');
    const mixed = commit('change README and app files');
    const regular = fromEvent('push', { before: malformed }, repo);
    assert.equal(regular.publicDocs, undefined);
    assert.equal(regular.registration, true);
    assert.deepEqual(regular.suites, order);

    git('update-index', '--chmod=+x', 'README.md');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '-m', 'change README mode');
    const executable = git('rev-parse', 'HEAD');
    assert.equal(fromEvent('push', { before: mixed }, repo).publicDocs, undefined);

    write('docs/portfolio-ai-native.md', document);
    rmSync(join(repo, 'README.md'));
    const moved = commit('move README');
    assert.equal(fromEvent('push', { before: executable }, repo).publicDocs, undefined);
    rmSync(join(repo, 'docs/portfolio-ai-native.md'));
    commit('remove portfolio');
    assert.equal(fromEvent('push', { before: moved }, repo).publicDocs, undefined);
    console.log(JSON.stringify({ case: 'public-docs-policy', verifiedLinks: 2, defaultFallback: true }));

  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
