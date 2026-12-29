import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { codexPlanner, runAgentRounds } from '../agent-rounds.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
const task = { id: 'value', goal: 'Return the value 2', scope: ['value.mjs'] };
const config = { id: 'fixture', goal: task.goal, scope: task.scope };
const plan = {
  steps: ['Read value.test.mjs and update the exported value'],
  criteria: ['normal', 'failure', 'boundary'].map(kind => ({ kind, check: 'node-test', expected: 'The exported value equals 2' })),
};

function fixture(t, { tests = 'normal' } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'agent-rounds-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const cwd = join(parent, 'repo');
  mkdirSync(cwd);
  git(cwd, 'init', '-qb', 'main');
  git(cwd, 'config', 'user.name', 'Fixture');
  git(cwd, 'config', 'user.email', 'fixture@example.invalid');
  git(cwd, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(cwd, 'value.mjs'), 'export default 0;\n');
  if (tests === 'skipped-with-output') {
    writeFileSync(join(cwd, 'value.test.mjs'),
      'import test from "node:test";\nconsole.log("pass 1");\ntest.skip("only test", () => {});\n');
  } else if (tests === 'normal') {
    writeFileSync(join(cwd, 'value.test.mjs'),
      'import assert from "node:assert/strict";\nimport value from "./value.mjs";\nassert.equal(value, 2);\n');
  }
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', 'fixture');
  git(cwd, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return { parent, cwd };
}

for (const scenario of ['retry', 'stop', 'false-accept', 'scope', 'budget', 'no-tests', 'skipped-with-output']) {
  test('agent rounds: ' + scenario, async t => {
    const noPassingTests = ['no-tests', 'skipped-with-output'].includes(scenario);
    const { parent, cwd } = fixture(t, { tests: noPassingTests ? scenario : 'normal' });
    const observed = [];
    let implementations = 0;
    const result = await runAgentRounds({ ...config, ...(scenario === 'budget' && { repairs: 0 }) }, parent, {
      cwd,
      planner: async ({ role, cwd: planning }) => {
        assert.notEqual(planning, cwd);
        assert.equal(git(planning, 'rev-parse', 'HEAD'), git(cwd, 'rev-parse', 'HEAD'));
        assert.equal(readFileSync(join(planning, 'value.mjs'), 'utf8'), 'export default 0;\n');
        observed.push(role);
        return role === 'discover' ? { reason: 'Existing test fails', tasks: [task] } : plan;
      },
      worker: async ({ phase, spec, brief, lastFailure }) => {
        observed.push(phase);
        assert.notEqual(spec.worktree, cwd);
        assert.deepEqual(brief.steps, plan.steps);
        if (phase === 'implement') {
          if (implementations) assert.equal(lastFailure.decisionReason, 'Set value to 2');
          implementations++;
          writeFileSync(join(spec.worktree, scenario === 'scope' ? 'extra.mjs' : 'value.mjs'),
            'export default ' + implementations + ';\n');
          return { tokens: 10 };
        }
        const passed = implementations === 2;
        assert.equal(brief.verification.head, git(spec.worktree, 'rev-parse', 'HEAD'));
        assert.equal(brief.verification.observations.some(row => row.status === 'failed'), !passed);
        const decision = passed || scenario === 'false-accept' ? 'accept' : scenario === 'stop' ? 'stop' : 'retry';
        return { tokens: 10, output: {
          decision, reason: 'Set value to 2', policyFindings: [],
          criteria: brief.criteria.map(({ id }) => ({ id, passed: passed || scenario === 'false-accept', reason: 'Value check' })),
        } };
      },
    });
    assert.equal(result.status, scenario === 'retry' ? 'candidates-ready' : 'blocked', JSON.stringify(result.tasks));
    assert.deepEqual(observed, ['discover', 'plan', 'implement', ...((scenario === 'scope' || noPassingTests) ? [] : ['review']),
      ...(scenario === 'retry' ? ['implement', 'review'] : [])]);
    const [row] = result.tasks;
    const [tree] = result.worktrees;
    assert.match(row.reason, {
      retry: /review passed/u, stop: /judge stopped/u, 'false-accept': /evidence/u,
      scope: /outside the pinned scope/u, budget: /budget exhausted/u, 'no-tests': /verification command could not finish/iu,
      'skipped-with-output': /verification command could not finish/iu,
    }[scenario]);
    assert.deepEqual(row.verdicts.map(verdict => verdict.decision), {
      retry: ['retry', 'accept'], stop: ['stop'], 'false-accept': ['accept'], scope: [], budget: ['retry'], 'no-tests': [], 'skipped-with-output': [],
    }[scenario]);
    if (noPassingTests) {
      const receipt = JSON.parse(readFileSync(join(result.queue, 'task-' + row.id, 'verification.json'), 'utf8'));
      assert.equal(receipt.observations.find(check => check.name === 'node-test').passedTests, 0);
    }
    assert.equal(row.head, git(tree.worktree, 'rev-parse', 'HEAD'));
    assert.equal(git(cwd, 'status', '--porcelain'), '');
  });
}

test('rejects an out-of-scope discovery before planning or creating a task checkout', async t => {
  const { cwd, parent } = fixture(t);
  await assert.rejects(runAgentRounds(config, parent, {
    cwd,
    planner: async ({ role }) => {
      assert.equal(role, 'discover');
      return { reason: 'fixture', tasks: [{ ...task, scope: ['elsewhere.mjs'] }] };
    },
  }), /out-of-scope task/u);
});

test('rejects case-only task scope overlap when Git ignores case', async t => {
  const { cwd, parent } = fixture(t);
  git(cwd, 'config', 'core.ignorecase', 'true');
  await assert.rejects(runAgentRounds({ ...config, scope: ['src'] }, parent, {
    cwd,
    planner: async ({ role }) => {
      assert.equal(role, 'discover');
      return { reason: 'Two task proposals alias the same path', tasks: [
        { ...task, scope: ['src/App.mjs'] },
        { ...task, id: 'another', scope: ['src/app.mjs'] },
      ] };
    },
  }), /overlapping/u);
});

test('the planner deadline stops a CLI that ignores SIGTERM', { skip: process.platform === 'win32' }, async t => {
  const { parent, cwd } = fixture(t);
  const binary = join(parent, 'noncooperative-codex');
  const marker = join(cwd, 'planner.pid');
  writeFileSync(binary, [
    '#!' + process.execPath,
    'const { writeFileSync } = require("node:fs");',
    'process.on("SIGTERM", () => {});',
    'writeFileSync("planner.pid", String(process.pid));',
    'setInterval(() => {}, 1000);',
  ].join('\n'), { mode: 0o755 });
  await assert.rejects(codexPlanner({ role: 'discover', cwd, directory: parent, name: 'deadline',
    prompt: 'Inspect the synthetic repository', binary, timeoutMs: 1000 }), /invocation failed \(timeout\)/u);
  const pid = Number(readFileSync(marker, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
