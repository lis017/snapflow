import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const reviewDocs = new Set(['README.md', 'docs/portfolio-ai-native.md']);
const inlineLink = /!?\[([^[\]<>\\&\x60\r\n]+)\]\((?:<([^<>\r\n]+)>|([^\s()<>]+))\)/g;
const literalPath = target => /^[a-z\d._/-]+$/i.test(target)
  && !target.startsWith('/') && !target.endsWith('/') && !/(?:^|\/)\.{1,2}$/.test(target);
export const lowRiskStep = 'Verify independent low-risk acceptance';

export function reviewRisk(files, isProtected) {
  if (files.some(({ filename, previous_filename }) => isProtected(filename)
    || (previous_filename && isProtected(previous_filename)))) return 'high';
  return files.length === 1 && files.every(({ filename, status }) => status === 'modified' && reviewDocs.has(filename))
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
    const setextHeading = /^.*\S.*\r?\n[ \t>]*(?:=+|-+)[\t ]*\r?$/m;
    const oldSource = git('show', base + ':' + filename);
    // Inspect both complete versions so editing a continuation cannot hide its link syntax.
    const hasUnsupportedMarkup = document => {
      const normalized = document.replaceAll('\r\n', '\n');
      if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\ufeff]|\x60{3}|~{3}/.test(normalized)
        || /^(?:---|\+\+\+)[ \t]*\n/.test(normalized)) return true;
      return normalized.split('\n').some(line => {
        const unquoted = line.replace(/^ {0,3}(?:> ?)+/, '');
        const listContent = unquoted.replace(/^(?:(?:[-*+]|\d+[.)]) )+/, '');
        const delimiters = Array.from(unquoted.matchAll(/\x60+/g), match => match[0].length);
        for (let start = 0; start < delimiters.length; start++) {
          const end = delimiters.indexOf(delimiters[start], start + 1);
          if (end < 0) return true;
          start = end;
        }
        return /[[\]<>]/.test(unquoted.replace(inlineLink, '')) || /^[ \t]+\S/.test(listContent)
          || /^(?:[-*+]|\d+[.)])\t|\\\x60/.test(listContent);
      });
    };
    if ([oldSource, source].some(document => setextHeading.test(document) || hasUnsupportedMarkup(document))) {
      return { status: 'human-review-required', filename };
    }
    const diff = git('diff', '--no-ext-diff', '--no-textconv', '--unified=0', base, head, '--', filename);
    const lines = diff.split('\n');
    const hunk = lines.findIndex(line => line.startsWith('@@ '));
    if (hunk < 0 || lines.slice(hunk + 1).some(line => line.startsWith('@@ '))) {
      return { status: 'human-review-required', filename };
    }
    for (const change of lines.slice(hunk)) {
      if (change.startsWith('@@ ')) {
        const ranges = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(change);
        if (!ranges || (ranges[1] ?? '1') !== '1' || (ranges[2] ?? '1') !== '1') {
          return { status: 'human-review-required', filename };
        }
        continue;
      }
      if (change.startsWith('\\')) return { status: 'human-review-required', filename };
      if (!/^[+-]/.test(change)) continue;
      const line = change.slice(1);
      // Require a single prose line without a block opener, indentation, or an empty separator.
      if (!/^[\p{L}\p{N}]/u.test(line) || /^\d+[.)](?:\s|$)/.test(line)) {
        return { status: 'human-review-required', filename };
      }
      // Rich Markdown and anchors need a renderer or a human decision.
      const prose = line.replace(inlineLink, '$1');
      if (/!\[/.test(line)) return { status: 'human-review-required', filename };
      if (/[[\]<>\\#~|*_&@\x60]|\/\/|www\./i.test(prose)) {
        return { status: 'human-review-required', filename };
      }
      for (const [, , wrapped, bare] of line.matchAll(inlineLink)) {
        const target = wrapped ?? bare;
        if (!literalPath(target)) return { status: 'human-review-required', filename };
      }
    }
    // A context edit can turn unchanged text into a rendered link.
    for (const line of source.split('\n')) {
      for (const [, , wrapped, bare] of line.matchAll(inlineLink)) {
        const target = wrapped ?? bare;
        if (/^(?:https?:\/\/|mailto:|#)/i.test(target)) continue;
        if (!literalPath(target)) return { status: 'human-review-required', filename };
        const path = posix.normalize(posix.join(posix.dirname(filename), target));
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
