import { execFileSync, spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join, posix } from 'node:path';

export function usesCaseInsensitivePaths(cwd) {
  const git = statSync(join(cwd, '.git'), { throwIfNoEntry: false });
  const alias = statSync(join(cwd, '.GIT'), { throwIfNoEntry: false });
  return Boolean(git && alias && git.dev === alias.dev && git.ino === alias.ino);
}

const matchPath = (path, foldsCase) => foldsCase ? path.normalize('NFC').toLowerCase() : path;
const windowsAlias = part => /[. ]$|~[0-9]+(?:\.|$)|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);

export function isTaskScopePath(path) {
  return typeof path === 'string' && !/[:\\\x00-\x1f]/u.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..' && !windowsAlias(part));
}

export function sameWriteScope(left, right, foldsCase) {
  const first = matchPath(left, foldsCase);
  const second = matchPath(right, foldsCase);
  return first === second || first.startsWith(second + '/') || second.startsWith(first + '/');
}

export function assertTrustedTaskBase(cwd, base, trustedBase) {
  if (trustedBase !== undefined && !/^[0-9a-f]{40}$/.test(trustedBase)) throw new Error('Use a full --trusted-base SHA');
  const originMain = spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/main'], {
    cwd, windowsHide: true, stdio: 'ignore',
  });
  if (originMain.error) throw originMain.error;
  if (originMain.status !== 0 && (originMain.status !== 1 || trustedBase === undefined)) {
    throw new Error('Fetch origin/main or supply an operator-verified --trusted-base');
  }
  const trustedRef = originMain.status === 0 ? 'refs/remotes/origin/main' : trustedBase;
  const trusted = spawnSync('git', ['merge-base', '--is-ancestor', base, trustedRef], {
    cwd, windowsHide: true, stdio: 'ignore',
  });
  if (trusted.error) throw trusted.error;
  if (trusted.status !== 0) throw new Error('Use the fetched origin/main history or an operator-verified --trusted-base');
}

export function readTaskPolicy(cwd, base, scope) {
  const foldsCase = usesCaseInsensitivePaths(cwd);
  const options = { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
  const git = (...args) => execFileSync('git', args, options);
  const names = ['AGENTS.override.md', 'AGENTS.md'];
  const key = value => matchPath(value, foldsCase);
  const policyNames = names.map(key);
  const files = git('ls-tree', '-r', '-z', '--name-only', base).split('\0')
    .filter(path => policyNames.includes(key(posix.basename(path))));
  const directories = [...new Set(files.map(path => posix.dirname(path)))]
    .filter(directory => directory === '.' || scope.some(path => foldsCase
      ? sameWriteScope(directory, path, foldsCase) : path === directory
        || path.startsWith(directory + '/') || directory.startsWith(path + '/')))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  if (foldsCase && new Set(directories.map(path => matchPath(path, foldsCase))).size !== directories.length) {
    throw new Error('The pinned Git tree contains ambiguous paths on a case-insensitive filesystem');
  }
  const rules = [];
  for (const directory of directories) {
    for (const name of names) {
      const matches = files.filter(path => key(path) === key(posix.join(directory, name)));
      if (matches.length > 1) throw new Error('The pinned Git tree contains ambiguous policy filenames');
      const [path] = matches;
      if (!path || !git('--literal-pathspecs', 'ls-tree', '-z', base, '--', path).startsWith('100')) continue;
      const content = git('show', `${base}:${path}`).trim();
      if (!content) continue;
      rules.push({ path, content });
      break;
    }
  }
  return { base, rules };
}
