import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runBudgetedTurn } from '../codex-budget-worker.mjs';
import { runQueue } from '../run-task-queue.mjs';

const gate = fileURLToPath(new URL('../task-completion.mjs', import.meta.url));
const runner = fileURLToPath(new URL('../run-task-queue.mjs', import.meta.url));
const appServer = [
  "import { writeFileSync } from 'node:fs';",
  "import { createInterface } from 'node:readline';",
  "const [mode, root] = process.argv.slice(1);",
  "const file = name => root + '/' + name;",
  "const send = (method, extra) => console.log(JSON.stringify({method, params:{threadId:'test-thread', ...extra}}));",
  "const turn = status => ({id:'test-turn', status});",
  "const completed = status => send('turn/completed', {turn:turn(status)});",
  "const usage = totalTokens => send('thread/tokenUsage/updated', {turnId:'test-turn',tokenUsage:{total:{totalTokens}}});",
  "const reply = (id,result) => console.log(JSON.stringify({id,result}));",
  "const lines = createInterface({input:process.stdin});",
  "lines.on('line', line => {",
  "  const {id, method} = JSON.parse(line);",
  "  if (method === 'initialize') reply(id, {});",
  "  if (method === 'thread/start') reply(id, {thread:{id:'test-thread'}});",
  "  if (method === 'turn/start') {",
  "    reply(id, {turn:turn('inProgress')});",
  "    send('turn/started', {turn:turn('inProgress')});",
  "    writeFileSync(file('started'), 'yes');",
  "    if (mode === 'no-usage') { completed('completed'); return; }",
  "    usage(mode === 'tokens' ? 101 : 7);",
  "    if (mode === 'normal') { completed('completed'); return; }",
  "    setTimeout(() => writeFileSync(file('late-effect'), 'unexpected'), 5000).unref();",
  "  }",
  "  if (method === 'turn/interrupt') {",
  "    writeFileSync(file('interrupt'), 'yes');",
  "    if (mode !== 'stuck') { reply(id, {}); completed('interrupted'); }",
  "  }",
  "});",
].join('\n');

test('budget supervisor interrupts an active process and kills an unresponsive process', async t => {
  for (const [mode, expected, terminal] of [
    ['normal', null, 'completed'], ['tokens', 'tokens', 'interrupted'],
    ['stuck', 'time', 'process-exited'], ['no-usage', 'usage', 'completed'],
  ]) {
    await t.test(mode, async () => {
      const root = mkdtempSync(join(tmpdir(), 'queue-budget-worker-'));
      try {
        const checkpoints = [];
        let child;
        const result = await runBudgetedTurn({
          cwd: root, prompt: 'Synthetic fixture', phase: 'implement',
          remainingTokens: 100, timeoutMs: mode === 'stuck' ? 800 : 5000,
          checkpoint: progress => checkpoints.push(progress),
          launch: () => {
            child = spawn(process.execPath, ['--input-type=module', '-e', appServer, mode, root], {
              stdio: ['pipe', 'pipe', 'inherit'], detached: process.platform !== 'win32', windowsHide: true,
            });
            return child;
          },
        });
        assert.equal(result.stopReason, expected);
        assert.equal(result.terminalStatus, terminal);
        assert.equal(result.tokens, { normal: 7, tokens: 101, stuck: null, 'no-usage': null }[mode]);
        assert.ok(checkpoints.some(step => step.turnId === 'test-turn'));
        assert.ok(existsSync(join(root, 'started')));
        if (['tokens', 'stuck'].includes(mode)) {
          assert.ok(existsSync(join(root, 'interrupt')));
          assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
          assert.equal(existsSync(join(root, 'late-effect')), false);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('over-budget result stays uncommitted until an exact user approval increases cumulative limits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'queue-budget-approval-'));
  const worktree = join(root, 'candidate');
  const queue = join(root, 'queue');
  const task = join(queue, 'tiny');
  const git = (...args) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8', windowsHide: true }).trim();
  const state = () => JSON.parse(readFileSync(join(task, 'queue-state.json'), 'utf8'));
  const approve = (...args) => execFileSync(process.execPath, [runner, 'approve', queue, 'tiny', ...args], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    mkdirSync(worktree);
    mkdirSync(task, { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(join(worktree, 'README.md'), 'initial\n');
    git('add', 'README.md');
    git('commit', '-qm', 'Initial fixture');
    const base = git('rev-parse', 'HEAD');
    git('switch', '--quiet', '--detach', base);
    writeFileSync(join(task, 'task.json'), JSON.stringify({
      id: 'tiny', goal: 'Write a synthetic result', worktree, base, level: 'quick', author: 'fixture',
      requirements: [{ id: 'result', text: 'Write result' }],
      criteria: [{ id: 'result', requirement: 'result', kind: 'normal', check: 'diff', expected: 'Clean diff' }],
      scope: ['README.md'], resources: [], dependencies: [],
      budget: { verificationSeconds: 20, verificationRuns: 2, workerSeconds: 30, tokens: 100, repairs: 0 },
    }));
    execFileSync(process.execPath, [gate, 'pin', task], { windowsHide: true });
    const result = await runQueue(queue, async ({ remainingTokens, checkpoint }) => {
      assert.equal(remainingTokens, 100);
      checkpoint({ threadId: 'fixture', turnId: 'fixture-turn', tokens: 101 });
      writeFileSync(join(worktree, 'README.md'), 'complete\n');
      return { tokens: 101 };
    });
    const [row] = result.tasks;
    assert.equal(row.status, 'approval-needed');
    assert.equal(row.approval.reason, 'tokens');
    assert.equal(row.tokens, 101);
    assert.equal(git('rev-parse', 'HEAD'), base);
    assert.equal(state().calls[0].progress.turnId, 'fixture-turn');
    assert.equal(state().calls[0].status, 'interrupted');

    const waiting = await runQueue(queue, async () => assert.fail('approval bypassed'));
    assert.deepEqual(waiting.tasks[0].approval, row.approval);
    assert.throws(() => approve('old-request', '200', '45', '1'), /Approval request is no longer current/);
    assert.throws(() => approve(row.approval.id, '200', '45', '0'), /increase the exhausted limit/);
    assert.equal(JSON.parse(approve(row.approval.id, '200', '45', '1')).approved, row.approval.id);
    assert.throws(() => approve(row.approval.id, '300', '60', '2'), /Approval request is no longer current/);
    const resumed = await runQueue(queue, async ({ remainingTokens, attempt }) => {
      assert.equal(remainingTokens, 99);
      assert.equal(attempt, 2);
      assert.equal(readFileSync(join(worktree, 'README.md'), 'utf8'), 'complete\n');
      return { tokens: 7 };
    });
    assert.equal(resumed.tasks[0].status, 'ready', JSON.stringify(resumed.tasks[0]));
    assert.equal(resumed.tasks[0].workerCalls, 2);
    assert.equal(resumed.tasks[0].tokens, 108);
    assert.equal(git('show', 'HEAD:README.md'), 'complete');
    assert.equal(state().approvals.length, 1);

    git('reset', '--hard', base);
    writeFileSync(join(task, 'queue-state.json'), JSON.stringify({
      spentSeconds: 1, calls: [{ phase: 'implement', status: 'finished', tokens: 7 }],
    }));
    const exhausted = await runQueue(queue, async () => assert.fail('retry limit bypassed'));
    assert.equal(exhausted.tasks[0].approval.reason, 'retries');
    assert.equal(exhausted.tasks[0].workerCalls, 1);
    assert.equal(git('rev-parse', 'HEAD'), base);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
