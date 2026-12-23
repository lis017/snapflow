import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runQueue } from '../run-task-queue.mjs';

const gate = fileURLToPath(new URL('../task-completion.mjs', import.meta.url));
const cases = [
  { file: 'task.json', contents: '{' },
  { file: 'queue-state.json', contents: '{' },
  { file: 'queue-state.json', contents: '{"calls":null,"spentSeconds":0}' },
];

for (const { file, contents } of cases) {
  test(`isolates ${file} containing ${contents}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'snapflow-queue-isolation-'));
    try {
      const repo = join(root, 'repo');
      const queue = join(root, 'queue');
      mkdirSync(repo);
      mkdirSync(queue);
      const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'config', 'user.name', 'Queue fixture');
      git(repo, 'config', 'user.email', 'fixture@example.invalid');
      git(repo, 'config', 'commit.gpgsign', 'false');
      git(repo, 'commit', '--allow-empty', '-qm', 'fixture base');
      const base = git(repo, 'rev-parse', 'HEAD');
      for (const id of ['damaged', 'dependent', 'independent']) {
        const worktree = join(root, id);
        const task = join(queue, id);
        mkdirSync(task);
        git(repo, 'worktree', 'add', '-q', '--detach', worktree, base);
        writeFileSync(join(task, 'task.json'), JSON.stringify({
          id, goal: 'Write a synthetic result', worktree, base, level: 'quick', author: 'fixture',
          requirements: [{ id: 'result', text: 'Write the task id' }],
          criteria: [{ id: 'result', requirement: 'result', kind: 'normal', check: 'diff', expected: 'A clean diff' }],
          scope: ['result.txt'], dependsOn: id === 'dependent' ? ['damaged'] : [], resources: [], dependencies: [],
          budget: { verificationSeconds: 20, verificationRuns: 2, workerSeconds: 30, tokens: 100, repairs: 0 },
        }));
        execFileSync(process.execPath, [gate, 'pin', task]);
      }
      const path = join(queue, 'damaged', file);
      const original = existsSync(path) ? readFileSync(path, 'utf8') : null;
      writeFileSync(path, contents);
      const calls = [];
      const worker = async ({ spec }) => {
        calls.push(spec.id);
        writeFileSync(join(spec.worktree, 'result.txt'), spec.id + '\n');
        return { tokens: 7 };
      };
      const report = await runQueue(queue, worker);

      assert.deepEqual(calls, ['independent']);
      const rows = new Map(report.tasks.map(row => [row.id, row]));
      assert.deepEqual(report.counts, { blocked: 1, queued: 1, ready: 1 });
      assert.ok(rows.get('damaged').reason.includes(file));
      assert.equal(rows.get('damaged').workerCalls, null);
      assert.deepEqual(rows.get('dependent').waiting, ['damaged']);
      assert.equal(rows.get('independent').tokens, 7);
      assert.equal(readFileSync(path, 'utf8'), contents);
      assert.equal(git(join(root, 'damaged'), 'rev-parse', 'HEAD'), base);
      assert.equal(git(join(root, 'dependent'), 'rev-parse', 'HEAD'), base);
      assert.deepEqual(JSON.parse(readFileSync(join(queue, 'report.json'), 'utf8')), report);
      assert.equal(existsSync(join(queue, 'run.lock')), false);

      if (original === null) rmSync(path);
      else writeFileSync(path, original);
      const resumed = await runQueue(queue, worker);
      assert.deepEqual(resumed.counts, { ready: 3 });
      assert.deepEqual(calls, ['independent', 'damaged', 'dependent']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
