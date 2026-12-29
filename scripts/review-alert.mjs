import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const repository = fileURLToPath(new URL('../', import.meta.url));

export async function notifyReviewAlert(spec, originalHead, candidate, finding, assertEvidence, candidateDefinesCI = false) {
  const { repo, pr, recipient } = spec;
  if (!/^[a-zA-Z0-9-]+\/[\w][\w.-]*$/.test(repo) || !Number.isSafeInteger(pr) || pr < 1
    || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/.test(recipient)) throw new Error('Invalid GitHub alert destination');
  if (!/^[\w./-]+$/.test(finding.path) || !/^[a-z0-9-]{1,80}$/.test(finding.id)
    || ![0, 1].includes(finding.severity) || !Number.isSafeInteger(finding.line) || finding.line < 1) {
    throw new Error('Invalid GitHub alert finding');
  }
  const request = githubRequest();
  return withOwnerAlertLock(() => postReviewAlert(request, { repo, pr, recipient },
    originalHead, candidate, finding, assertEvidence, candidateDefinesCI), undefined, repo + '/' + pr);
}

export async function withOwnerAlertLock(action, file = join(tmpdir(), 'snapflow-owner-alert-lock.sqlite'), key = 'default') {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { timeout: 1000 });
  const token = randomUUID();
  let acquired = false;
  try {
    db.exec('CREATE TABLE IF NOT EXISTS alert_claims (key TEXT PRIMARY KEY, pid INTEGER NOT NULL, token TEXT NOT NULL)');
    const read = db.prepare('SELECT pid, token FROM alert_claims WHERE key = ?');
    const remove = db.prepare('DELETE FROM alert_claims WHERE key = ? AND token = ?');
    const claim = db.prepare('INSERT OR IGNORE INTO alert_claims VALUES (?, ?, ?)');
    for (let attempt = 0; attempt < 120; attempt++) {
      const previous = read.get(key);
      if (previous) {
        try { process.kill(previous.pid, 0); }
        catch (error) { if (error.code === 'ESRCH') remove.run(key, previous.token); }
      }
      acquired = claim.run(key, process.pid, token).changes === 1;
      if (acquired) return await action();
      if (attempt < 119) await wait(250);
    }
    throw new Error('Another local run is posting this PR owner alert');
  } finally {
    if (acquired) db.prepare('DELETE FROM alert_claims WHERE key = ? AND token = ?').run(key, token);
    db.close();
  }
}

export async function notifyLocalOnce(key, display) {
  const file = join(tmpdir(), 'snapflow-owner-notices.sqlite');
  const { DatabaseSync } = await import('node:sqlite');
  return withOwnerAlertLock(async () => {
    const db = new DatabaseSync(file, { timeout: 1000 });
    try {
      db.exec('CREATE TABLE IF NOT EXISTS local_notices (key TEXT PRIMARY KEY)');
      if (db.prepare('SELECT key FROM local_notices WHERE key = ?').get(key)) return false;
      if (!await display()) return false;
      db.prepare('INSERT INTO local_notices VALUES (?)').run(key);
      return true;
    } finally {
      db.close();
    }
  }, undefined, 'local:' + key);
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

export async function postReviewAlert(request, { repo, pr, recipient }, originalHead, candidate, finding, assertEvidence, candidateDefinesCI = false) {
  if (candidate !== originalHead) throw new Error('Owner alert requires the reviewed candidate on the PR');
  const comments = `/repos/${repo}/issues/${pr}/comments`;
  const readPull = async () => (await request('/repos/' + repo + '/pulls/' + pr)).data;
  const assertCurrent = async pull => {
    await assertEvidence?.(pull);
    if (pull.state !== 'open' || pull.head.sha !== originalHead) throw new Error('PR is closed or has moved');
    return pull;
  };
  const requireCurrent = async () => assertCurrent(await readPull());
  const reviewed = await requireCurrent();
  const digest = createHash('sha256').update(reviewed.body ?? '').digest('hex');
  // The public PR gets the verified location and policy status, with review prose kept local.
  const findingKey = createHash('sha256').update(finding.id).digest('hex');
  const marker = ['<!-- snapflow-review', originalHead, findingKey, finding.path, finding.line].join(':') + ' -->';
  const evidence = '기준 ' + (reviewed.base?.sha ?? '') + ' · PR 본문 지문 ' + digest;
  const details = '후보 ' + candidate + ' · ' + finding.path + ':' + finding.line;
  const assurance = candidateDefinesCI
    ? '\n검수 코드 또는 CI 정의가 바뀌었습니다. GitHub 성공 표시는 후보의 자체 실행 결과이며, 신뢰한 CI의 독립 검증은 담당자 확인이 필요합니다.'
    : '';
  async function recheckComment(comment) {
    try {
      await requireCurrent();
    } catch (error) {
      if (Number.isSafeInteger(comment.id) && comment.id > 0) {
        await request('/repos/' + repo + '/issues/comments/' + comment.id, {
          body: marker + '\n현재 PR과 검수 근거의 일치를 확인할 수 없어 이 판단 요청은 효력을 잃었습니다.',
        }, 'PATCH');
      }
      throw error;
    }
  }
  const body = [
    marker,
    '담당자 ' + recipient + ' · P' + finding.severity + (finding.id === 'sensitive-change'
      ? ' 보호 변경 승인 요청. 두 봇의 합의와 현재 후보의 CI 통과를 확인했습니다.'
      : ' 차단 결함 판단 요청. 두 봇이 결함을 확인했으며, 해결 전까지 후보는 차단 상태입니다.'),
    '',
    details,
    evidence + assurance,
    finding.id === 'sensitive-change'
      ? '이 요청은 위 후보·기준·PR 본문이 유지되고 현재 필수 CI가 모두 성공한 경우에만 유효합니다.'
      : '이 요청은 위 후보·기준·PR 본문이 유지되는 동안에만 유효합니다.',
  ].join('\n');
  const { data: author } = await request('/user');
  async function findPrevious() {
    for (let page = 1; ; page++) {
      const { data, more } = await request(comments + '?per_page=100&page=' + page);
      const previous = data.find(comment => comment.user?.id === author.id && comment.body?.includes(marker));
      if (previous || !more) return previous;
    }
  }
  async function saveComment(path, method) {
    let posted;
    try {
      ({ data: posted } = await request(path, { body }, method));
    } catch (error) {
      // The write may have succeeded before its response was lost. Reconcile before releasing the alert lock.
      posted = await findPrevious();
      if (posted?.body !== body) throw error;
    }
    await recheckComment(posted);
  }
  const previous = await findPrevious();
  if (previous) {
    await recheckComment(previous);
    if (previous.body === body) return false;
    await saveComment('/repos/' + repo + '/issues/comments/' + previous.id, 'PATCH');
    return true;
  }
  await requireCurrent();
  await saveComment(comments, 'POST');
  return true;
}
