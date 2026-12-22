import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const labSuites = ['incident', 'otel', 'opensearch', 'elastic'];

const owns = {
  incident: path => path.startsWith('scripts/ops-incident/'),
  otel: path => path.startsWith('scripts/benchmarks/otel-retention/'),
  opensearch: path => path.startsWith('ops-opensearch/')
    || path === 'scripts/benchmarks/opensearch-rollover.mjs',
  elastic: path => path.startsWith('scripts/benchmarks/es-replay/'),
};
const docsOnly = /^docs\/measurements\/(?:[^/]+\/)*[^/]+\.(md|jsonl)$/u;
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

export function fromEvent(eventName, event, cwd = process.cwd()) {
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.error || result.status !== 0) throw new Error('Git history or diff unavailable');
    return result.stdout;
  };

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
    return select(names.slice(0, -1).split('\0'));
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
  console.log(JSON.stringify(result));
  appendFileSync(process.env.GITHUB_OUTPUT, [...labSuites
    .map(suite => suite + '=' + result.suites.includes(suite)), 'registration=' + result.registration].join('\n') + '\n');
}
