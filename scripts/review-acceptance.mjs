import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const reviewDocs = new Set(['README.md', 'docs/portfolio-ai-native.md']);
export const lowRiskStep = 'Verify independent low-risk acceptance';

export function reviewRisk(files, isProtected) {
  if (files.some(({ filename, previous_filename }) => isProtected(filename)
    || (previous_filename && isProtected(previous_filename)))) return 'high';
  return files.length && files.every(({ filename, status }) => status === 'modified' && reviewDocs.has(filename))
    ? 'low' : 'medium';
}

export function independentAcceptance(cwd, base, head) {
  if (![base, head].every(sha => /^[a-f0-9]{40}$/.test(sha))) throw new Error('Expected full candidate and base SHAs');
  const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  const pairs = git('diff', '--raw', '--no-renames', '-z', base, head, '--').split('\0');
  const files = [];
  for (let i = 0; i < pairs.length - 1; i += 2) {
    const [before, after, , , status] = pairs[i].slice(1).split(' ');
    files.push({ filename: pairs[i + 1], status: before === '100644' && after === '100644' && status === 'M'
      ? 'modified' : 'structural-change' });
  }
  if (reviewRisk(files, () => false) !== 'low') return { status: 'human-review-required' };
  // Read the exact committed tree, including link targets outside the changed documents.
  const paths = new Set(git('ls-tree', '-r', '-t', '--name-only', '-z', head).split('\0').filter(Boolean));
  for (const { filename } of files) {
    const source = git('show', head + ':' + filename);
    if (!source.trim() || source.includes('\0')) return { status: 'independent-acceptance-failed', filename };
    const added = git('diff', '--no-ext-diff', '--no-textconv', '--unified=0', base, head, '--', filename)
      .split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++ '));
    for (const line of added) {
      for (const [, wrapped, bare] of line.matchAll(/\]\(\s*(?:<([^>]+)>|([^\s)]+))/g)) {
        const target = (wrapped ?? bare).split(/[?#]/, 1)[0];
        if (!target || /^(?:https?:|mailto:|\/\/)/i.test(target)) continue;
        const path = posix.normalize(posix.join(posix.dirname(filename), decodeURIComponent(target))).replace(/\/$/, '');
        if (!paths.has(path)) return { status: 'independent-acceptance-failed', filename, target };
      }
    }
  }
  return { status: 'passed' };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , base, head, mode] = process.argv;
  const result = independentAcceptance(process.cwd(), base, head);
  console.log(JSON.stringify(result));
  if (mode === '--ci' && result.status === 'passed') {
    appendFileSync(process.env.GITHUB_OUTPUT, 'passed=true\n');
  }
  if (result.status === 'independent-acceptance-failed') process.exitCode = 1;
}
