import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';

export function sameWriteScope(left, right) {
  const first = left.toLowerCase();
  const second = right.toLowerCase();
  return first === second || first.startsWith(second + '/') || second.startsWith(first + '/');
}

export function readTaskPolicy(cwd, base, scope) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const names = ['AGENTS.override.md', 'AGENTS.md'];
  const paths = new Set([...scope, ...names]);
  for (const path of scope) {
    for (let directory = posix.dirname(path); directory !== '.'; directory = posix.dirname(directory)) {
      for (const name of names) paths.add(posix.join(directory, name));
    }
  }
  const files = git('--literal-pathspecs', 'ls-tree', '-rz', '--full-tree', base, '--', ...paths).split('\0').flatMap(entry => {
    const [kind, path] = entry.split('\t');
    return kind.startsWith('100') && /(?:^|\/)AGENTS(?:\.override)?\.md$/.test(path) ? [path] : [];
  });
  const directories = [...new Set(files.map(path => posix.dirname(path)))]
    .filter(directory => directory === '.' || scope.some(path => sameWriteScope(directory, path)))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const rules = [];
  for (const directory of directories) {
    for (const name of names) {
      const path = posix.join(directory, name);
      if (!files.includes(path)) continue;
      const content = git('show', `${base}:${path}`).trim();
      if (!content) continue;
      rules.push({ path, content });
      break;
    }
  }
  return { base, rules };
}
