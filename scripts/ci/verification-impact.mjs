import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { posix, resolve } from 'node:path';

export const labSuites = ['incident', 'otel', 'opensearch', 'elastic'];

const owns = {
  incident: path => path.startsWith('scripts/ops-incident/'),
  otel: path => path.startsWith('scripts/benchmarks/otel-retention/'),
  opensearch: path => path.startsWith('ops-opensearch/')
    || path === 'scripts/benchmarks/opensearch-rollover.mjs',
  elastic: path => path.startsWith('scripts/benchmarks/es-replay/'),
};
const docsOnly = /^docs\/measurements\/(?:[^/]+\/)*[^/]+\.(md|jsonl)$/u;
const publicDocuments = new Set(['README.md', 'docs/portfolio-ai-native.md']);
const commitId = /^(?!0{40}$)[0-9a-f]{40}$/;

const full = reason => ({ suites: [...labSuites], registration: true, reason });

export function select(paths) {
  if (!paths?.length) return full('No reliable nonempty change set');
  const affected = new Set();
  for (const path of paths) {
    if (/[\u0000-\u001f\u007f\ufffd\\]/u.test(path)) return full('Unclassifiable path encoding');
    const owner = labSuites.find(suite => owns[suite](path));
    if (owner) affected.add(owner);
    else if (!docsOnly.test(path)) return full('Unmapped or shared change');
  }
  return { suites: labSuites.filter(suite => affected.has(suite)), registration: false, reason: 'Mapped Git paths' };
}

function gitIn(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('Git command failed: ' + args[0]);
  return result.stdout;
}

export function checkPublicDocs(scope, cwd = process.cwd()) {
  if (!scope) throw new Error('No proven public document diff');
  const git = (...args) => gitIn(cwd, ...args);
  git('diff', '--check', '--no-ext-diff', scope.base, scope.head, '--');
  const tracked = new Set(git('ls-tree', '-rz', '--name-only', scope.head).split('\0').filter(Boolean));
  const directories = new Set(['.']);
  for (const file of tracked) {
    for (let dir = posix.dirname(file); !directories.has(dir); dir = posix.dirname(dir)) {
      directories.add(dir);
    }
  }

  let checked = 0;
  for (const file of scope.paths) {
    let fence;
    const lines = git('show', scope.head + ':' + file).split(/\r?\n/u);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
        continue;
      }
      if (fence) continue;
      for (const link of line.matchAll(/\]\(\s*(?:<([^>]+)>|([^\s)]+))(?=[\s)])/gu)) {
        const destination = link[1] ?? link[2];
        const target = destination.split(/[?#]/u, 1)[0];
        if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(target)) continue;
        let decoded;
        try {
          decoded = decodeURIComponent(target);
        } catch {
          throw new Error(file + ':' + (index + 1) + ' has an invalid inline link');
        }
        const path = posix.normalize(decoded.startsWith('/')
          ? decoded.replace(/^\/+/, '') : posix.join(posix.dirname(file), decoded)).replace(/\/$/u, '');
        if (!tracked.has(path) && !directories.has(path)) {
          throw new Error(file + ':' + (index + 1) + ' has an untracked inline link target: ' + target);
        }
        checked++;
      }
    }
  }
  return checked;
}

export function fromEvent(eventName, event, cwd = process.cwd()) {
  const git = (...args) => gitIn(cwd, ...args);

  try {
    const isPr = eventName === 'pull_request';
    const eventBase = isPr ? event?.pull_request?.base?.sha
      : eventName === 'push' ? event?.before : null;
    if (!commitId.test(eventBase)) return full('Event has no usable comparison base');
    const head = git('rev-parse', 'HEAD').trim();
    const base = isPr ? git('merge-base', eventBase, head).trim() : eventBase;
    if (!commitId.test(base) || !commitId.test(head)) return full('No single comparison range');
    const names = git('diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', base, head, '--');
    if (!names.endsWith('\0')) return full('Empty or incomplete Git diff');
    const paths = names.slice(0, -1).split('\0');
    if (paths.every(path => publicDocuments.has(path))) {
      git('merge-base', '--is-ancestor', eventBase, head);
      const raw = git('diff', '--raw', '--no-renames', '--no-ext-diff', '--abbrev=40', '-z', base, head, '--');
      const records = raw.slice(0, -1).split('\0');
      if (raw.endsWith('\0') && records.length === paths.length * 2 && paths.every((path, index) =>
        /^:100644 100644 [0-9a-f]{40} [0-9a-f]{40} M$/.test(records[index * 2])
          && records[index * 2 + 1] === path)) {
        return { suites: [], registration: false, reason: 'Proven public docs edit', publicDocs: { base, head, paths } };
      }
    }
    return select(paths);
  } catch {
    return full('Git history or diff unavailable');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let event;
  try {
    event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  } catch {
    // A missing or invalid event selects all four suites.
  }
  const result = fromEvent(process.env.GITHUB_EVENT_NAME, event);
  if (process.argv[2] === '--check-public-docs') {
    const count = checkPublicDocs(result.publicDocs);
    console.log(JSON.stringify({ publicDocs: result.publicDocs.paths, checkedLocalLinks: count }));
  } else {
    console.log(JSON.stringify(result));
    appendFileSync(process.env.GITHUB_OUTPUT, [...labSuites
      .map(suite => suite + '=' + result.suites.includes(suite)), 'registration=' + result.registration,
    'public_docs=' + Boolean(result.publicDocs)].join('\n') + '\n');
  }
}
