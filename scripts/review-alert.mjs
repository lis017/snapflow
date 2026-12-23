import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const repository = fileURLToPath(new URL('../', import.meta.url));

export async function notifyReviewAlert(spec, originalHead, candidate, finding, assertEvidence) {
  const { repo, pr, recipient } = spec;
  if (!/^[a-zA-Z0-9-]+\/[\w][\w.-]*$/.test(repo) || !Number.isSafeInteger(pr) || pr < 1
    || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/.test(recipient)) throw new Error('Invalid GitHub alert destination');
  if (!/^[\w./-]+$/.test(finding.path) || !/^[a-z0-9-]{1,80}$/.test(finding.id)
    || ![0, 1].includes(finding.severity) || !Number.isSafeInteger(finding.line) || finding.line < 1) {
    throw new Error('Invalid GitHub alert finding');
  }
  const request = githubRequest();
  await withOwnerAlertLock(() => postReviewAlert(request, { repo, pr, recipient },
    originalHead, candidate, finding, assertEvidence));
}

export async function withOwnerAlertLock(action, file = join(tmpdir(), 'snapflow-owner-alert-lock.sqlite')) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { timeout: 100 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        if (error.errcode !== 5 || attempt >= 119) throw error;
        await wait(250);
      }
    }
    // SQLite releases the write lock when this process exits, including after an interruption.
    try {
      return await action();
    } finally {
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
  }
}
export function githubRequest() {
  const credentials = process.env.GH_TOKEN || execFileSync('git', ['credential', 'fill'], {
    cwd: repository, encoding: 'utf8', input: 'protocol=https\nhost=github.com\n\n',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000,
  }).match(/^password=(.+)$/m)?.[1].trim();
  if (!credentials) throw new Error('GitHub credential unavailable');
  return async (path, body, method = 'POST') => {
    const send = () => fetch(`https://api.github.com${path}`, {
      headers: { Authorization: `Bearer ${credentials}`, Accept: 'application/vnd.github+json',
        'User-Agent': 'snapflow-two-bot-review', ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method, body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    let response;
    try {
      response = await send();
    } catch (error) {
      if (body || !['TypeError', 'TimeoutError'].includes(error.name)) throw error;
      // A build can outlive the connection used to read the PR before verification.
      response = await send();
    }
    if (!response.ok) throw new Error(`GitHub request failed (${response.status})`);
    return { data: await response.json(), more: response.headers.get('link')?.includes('rel="next"') };
  };
}

export async function postReviewAlert(request, { repo, pr, recipient }, originalHead, candidate, finding, assertEvidence) {
  if (candidate !== originalHead) throw new Error('Owner alert requires the reviewed candidate on the PR');
  const comments = `/repos/${repo}/issues/${pr}/comments`;
  const requireCurrent = async () => {
    const { data: pull } = await request(`/repos/${repo}/pulls/${pr}`);
    assertEvidence?.(pull);
    if (pull.state !== 'open' || pull.head.sha !== originalHead) throw new Error('PR is closed or has moved');
    return pull;
  };
  const reviewed = await requireCurrent();
  const digest = createHash('sha256').update(reviewed.body ?? '').digest('hex');
  const marker = ['<!-- snapflow-review', originalHead, finding.id, finding.path, finding.line].join(':') + ' -->';
  const evidence = '기준 ' + (reviewed.base?.sha ?? '') + ' · PR 본문 지문 ' + digest;
  const details = '후보 ' + candidate + ' · ' + finding.path + ':' + finding.line;
  const { data: author } = await request('/user');
  for (let page = 1; ; page++) {
    const { data, more } = await request(comments + '?per_page=100&page=' + page);
    const previous = data.find(comment => comment.user?.id === author.id && comment.body?.includes(marker));
    if (previous) {
      if (previous.body.includes(evidence)) return;
      await requireCurrent();
      await request('/repos/' + repo + '/issues/comments/' + previous.id, {
        body: marker + '\n두 봇이 수정된 PR 근거에서 동일한 담당자 판단을 확인했습니다.\n\n' + details + '\n' + evidence,
      }, 'PATCH');
      return;
    }
    if (!more) break;
  }
  await requireCurrent();
  await request(comments, { body: marker + '\n@' + recipient + ' 두 봇이 같은 P' + finding.severity
    + ' 건에 담당자 판단이 필요하다고 확인했습니다.\n\n' + details + '\n' + evidence });
}
