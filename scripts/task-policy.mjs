import { execFileSync, spawnSync } from 'node:child_process';
import { posix } from 'node:path';

export function sameWriteScope(left, right) {
  const first = left.toLowerCase();
  const second = right.toLowerCase();
  return first === second || first.startsWith(second + '/') || second.startsWith(first + '/');
}

export function readTaskPolicy(cwd, base, scope) {
  const options = { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
  const git = (...args) => execFileSync('git', args, options);
  const names = ['AGENTS.override.md', 'AGENTS.md'];
  const discovery = spawnSync('git', ['grep', '-Ilz', '--no-textconv', '-e', '.', base, '--',
    ...names.map(name => ':(glob)**/' + name)], options);
  if (discovery.error) throw discovery.error;
  if (discovery.status === 1) return { base, rules: [] };
  if (discovery.status !== 0) throw new Error('Unable to locate policy documents at the pinned base');
  const files = discovery.stdout.split('\0').filter(Boolean).map(entry => entry.slice(base.length + 1));
  const directories = [...new Set(files.map(path => posix.dirname(path)))]
    .filter(directory => directory === '.' || scope.some(path => sameWriteScope(directory, path)))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const rules = [];
  for (const directory of directories) {
    for (const name of names) {
      const path = posix.join(directory, name);
      if (!files.includes(path) || !git('--literal-pathspecs', 'ls-tree', '-z', base, '--', path).startsWith('100')) continue;
      const content = git('show', `${base}:${path}`).trim();
      if (!content) continue;
      rules.push({ path, content });
      break;
    }
  }
  return { base, rules };
}
