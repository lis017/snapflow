import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lowRiskStep, reviewRisk } from './review-acceptance.mjs';
import { githubRequest } from './review-alert.mjs';
import { reviewPacket } from './team-review.mjs';

const reviewRecord = (head, base, evidence) => ['SnapFlow two-bot review', head, base, evidence].join('\n');
const draftMarker = '<!-- snapflow-managed-draft -->';
export const managedDraft = pull => Boolean(pull.draft && pull.body?.toLowerCase().includes(draftMarker));
const evidenceHash = pull => createHash('sha256').update(pull.body ?? '').digest('hex');
const waitingCI = status => ['checks-pending', 'ci-evidence-missing'].includes(status);
const sha = /^[a-f0-9]{40}$/;
const repository = /^[\w.-]+\/[\w.-]+$/;
const ref = /^[\w.-]+(?:\/[\w.-]+)*$/;
const sensitive = /^(?:\.github\/|AGENTS\.md$|scripts\/|infra\/|deploy\/|gitops\/|k8s\/)|(?:^|\/)(?:db\/migration|auth|security|gradle|\.mvn)(?:\/|$)|(?:^|\/)(?:application[^/]*\.(?:ya?ml|properties)|pom\.xml|(?:mvnw|gradlew)(?:\.cmd|\.bat)?|(?:build|settings)\.gradle(?:\.kts)?|gradle\.properties|gradle\.lockfile|libs\.versions\.toml|package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-(?:lock|workspace)\.yaml|yarn\.lock|bun\.lockb?|\.(?:npmrc|yarnrc(?:\.yml)?)|Dockerfile[^/]*|compose[^/]*\.ya?ml)$/i;
export class StaleEvidence extends Error {}
export class CandidateMoved extends Error {}

export async function recheckEvidence(run) {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof StaleEvidence)) throw error;
    return run();
  }
}

const protectedPackage = /^backend\/src\/main\/java\/com\/aiworkscheduler\/(?:account|reminder)\//i;
const authSource = /(?:^|\/)(?:auth|security|oauth|oidc|jwt|credential|password)[^/]*\.(?:java|tsx?|vue)$/i;
const deployManifest = /(?:^|\/)(?:Jenkinsfile(?:\.[^/]+)?|Procfile|render\.ya?ml|fly\.toml|railway\.(?:toml|json)|northflank\.ya?ml|vercel\.json|netlify\.toml|kustomization\.ya?ml|[^/]+\.tf(?:vars)?(?:\.json)?)$/i;
const executableConfig = /(?:^|\/)(?:scripts|\.codex)\/|(?:^|\/)(?:vite|vitest|webpack|rollup|playwright|jest|postcss|tailwind|eslint|babel)\.config\.[cm]?[jt]s$/i;
export const isSensitive = path => sensitive.test(path) || protectedPackage.test(path) || authSource.test(path)
  || deployManifest.test(path) || executableConfig.test(path);

function gitPush(cwd, repo, branch, head, previous) {
  const destination = 'refs/heads/' + branch;
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'push', '--force-with-lease=' + destination + ':' + (previous ?? ''),
    'https://github.com/' + repo + '.git', head + ':' + destination], {
    cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    timeout: 120_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export async function openDelivery(spec, worktree, base, { request = githubRequest(), push = gitPush, pin = {} } = {}) {
  const { repo, recipient, target = 'main', title } = spec;
  const body = typeof spec.body === 'string' ? spec.body + '\n\n' + draftMarker : spec.body;
  let number = spec.pr ?? pin.pr;
  if (!repository.test(repo) || target !== 'main' || !sha.test(base) || worktree.base !== base
    || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/.test(recipient)
    || (number !== undefined && (!Number.isSafeInteger(number) || number < 1))) throw new Error('Invalid delivery configuration or stale base');
  const api = '/repos/' + repo;
  const [repositoryInfo, actor] = await Promise.all([request(api), request('/user')]);
  const owner = repositoryInfo.data.owner;
  if (owner?.type !== 'User' || owner.login !== recipient || owner.id !== actor.data.id) {
    throw new Error('Automatic delivery requires the personal repository owner account');
  }
  const baseCurrent = async () => {
    const { data } = await request(api + '/git/ref/heads/' + target);
    if (data.object.sha !== base) throw new CandidateMoved('Target SHA changed');
  };
  let branch = spec.branch;
  let previous;
  let reviewedEvidence;
  const assertPin = head => {
    if (Object.hasOwn(pin, 'head') && pin.head !== head) throw new CandidateMoved('PR branch changed during re-review');
  };
  const branchHead = async () => {
    const refPath = 'heads/' + branch.split('/').map(encodeURIComponent).join('/');
    const { data: refs } = await request(api + '/git/matching-refs/' + refPath);
    return refs.find(entry => entry.ref === 'refs/heads/' + branch)?.object.sha;
  };
  const matchingPulls = async () => {
    const query = new URLSearchParams({ state: 'open', head: repo.split('/')[0] + ':' + branch });
    const { data: pulls } = await request(api + '/pulls?' + query);
    if (pulls.length > 1) throw new Error('Multiple PRs match the delivery branch');
    return pulls;
  };
  const acceptsDraft = pull => !pull.draft || managedDraft(pull);
  const inspect = async expected => {
    const { data: pull } = await request(api + '/pulls/' + number);
    if (pull.state !== 'open' || !acceptsDraft(pull)) throw new CandidateMoved('PR is closed or draft');
    if (pull.user?.id !== owner.id) throw new Error('Automatic delivery requires a pull request opened by the repository owner');
    if (pull.base.repo.full_name !== repo || pull.base.ref !== target
      || pull.head.repo?.full_name !== repo || (branch && pull.head.ref !== branch)) throw new Error('PR is not eligible for this delivery');
    if (pull.base.sha !== base || (expected && pull.head.sha !== expected)) throw new CandidateMoved('PR head or base changed');
    return pull;
  };
  await baseCurrent();
  if (!number) {
    if (typeof branch !== 'string' || !ref.test(branch) || branch === target
      || typeof title !== 'string' || !title.trim() || typeof body !== 'string') {
      throw new Error('New PR requires a separate branch, title and body');
    }
    number = (await matchingPulls())[0]?.number;
    if (!number) {
      const remote = await branchHead();
      assertPin(remote);
      if (remote) {
        if (remote !== worktree.initial.head && !worktree.contains(remote, worktree.initial.head)) {
          throw new CandidateMoved('Existing delivery branch is outside the reviewed candidate history');
        }
        previous = remote;
      }
    }
  }
  if (number) {
    const pull = await inspect();
    assertPin(pull.head.sha);
    if (pull.head.sha !== worktree.initial.head && !worktree.contains(pull.head.sha, worktree.initial.head)) {
      throw new CandidateMoved('Existing PR head is outside the reviewed candidate history');
    }
    branch = pull.head.ref;
    previous = pull.head.sha;
    reviewedEvidence = evidenceHash(pull);
  }
  pin.head = previous;
  pin.pr = number;
  if (typeof branch !== 'string' || !ref.test(branch) || branch === target) throw new Error('Invalid delivery branch');
  async function openDraft(reviewedBody) {
    await baseCurrent();
    if (await branchHead() !== previous) throw new CandidateMoved('Delivery branch changed before opening its PR');
    if (body !== reviewedBody) throw new StaleEvidence('The draft body changed after the reviewed proposal was prepared');
    let created;
    try {
      ({ data: created } = await request(api + '/pulls', { head: branch, base: target, title, body: reviewedBody, draft: true }));
      if (!Number.isSafeInteger(created?.number) || created.number < 1) {
        throw new Error('GitHub did not return the created PR');
      }
    } catch (error) {
      created = undefined;
      const [recovered] = await matchingPulls().catch(() => []);
      if (!Number.isSafeInteger(recovered?.number) || recovered.number < 1) throw error;
      if (!Object.hasOwn(recovered, 'body') || recovered.body !== reviewedBody) {
        if (!managedDraft(recovered) || recovered.user?.id !== owner.id || recovered.title !== title
          || recovered.head?.sha !== previous || recovered.base?.sha !== base || recovered.base?.ref !== target) {
          throw new CandidateMoved('Recovered PR does not match the reviewed proposal');
        }
        number = recovered.number;
        await inspect(previous);
        pin.pr = number;
        throw new StaleEvidence('The recovered draft changed before independent review');
      }
      number = recovered.number;
    }
    if (created && (created.head?.sha !== previous || created.base?.sha !== base)) {
      // GitHub creates from branch names. Close only the new PR returned by our own request.
      await request(api + '/pulls/' + created.number, { state: 'closed' }, 'PATCH');
      throw new CandidateMoved('GitHub opened the PR at a different head or base');
    }
    if (created) number = created.number;
  }
  return {
    get number() { return number; },
    async readProposal() {
      await baseCurrent();
      if (!number) return { number: null, body };
      const pull = await inspect(previous);
      if (evidenceHash(pull) !== reviewedEvidence) throw new StaleEvidence('PR evidence changed before the first review');
      return pull;
    },
    async readPublished(head) {
      if (!number || previous !== head) return null;
      const pull = await inspect(head);
      reviewedEvidence = evidenceHash(pull);
      return pull;
    },
    async alertHead(candidate, { blockingReport = false } = {}) {
      if (!number || candidate !== previous) return null;
      await baseCurrent();
      const pull = await inspect(previous);
      const assertEvidence = current => {
        if (current.state !== 'open' || !acceptsDraft(current) || Boolean(current.draft) !== Boolean(pull.draft)
          || current.head.sha !== candidate
          || current.base.ref !== target || current.base.sha !== base
          || current.base.repo.full_name !== repo || current.head.ref !== branch || current.head.repo?.full_name !== repo) {
          throw new CandidateMoved('PR branch or target SHA changed before the owner alert');
        }
        if (evidenceHash(current) !== reviewedEvidence) throw new StaleEvidence('PR evidence changed before the owner alert');
      };
      assertEvidence(pull);
      const binding = worktree.publicationEvidence?.(pull.head.sha);
      if (!blockingReport && binding && binding !== reviewedEvidence) return null;
      return { head: pull.head.sha, draft: Boolean(pull.draft), evidence: reviewedEvidence, assertEvidence };
    },
    async publish(candidate, team) {
      await baseCurrent();
      const active = number ? await inspect(previous) : null;
      const reviewedBody = active ? active.body : body;
      if (active && !Object.hasOwn(active, 'body')) throw new Error('GitHub PR body is unavailable');
      if (active && reviewedEvidence && evidenceHash(active) !== reviewedEvidence) {
        throw new StaleEvidence('PR evidence changed before publication');
      }
      const packet = reviewPacket({ head: candidate.head, body: reviewedBody }, team);
      if (packet.blocked) throw new Error('PR evidence incomplete: ' + packet.missing.join(', '));
      const approvedEvidence = evidenceHash({ body: reviewedBody });
      const binding = worktree.publicationEvidence?.(candidate.head);
      const needsBinding = worktree.publicationEvidence && binding !== approvedEvidence;
      if (candidate.head !== previous || needsBinding) {
        if (!number && previous && previous !== worktree.initial.head
          && !/^[a-f0-9]{64}$/.test(worktree.publicationEvidence?.(previous) ?? '')) {
          throw new CandidateMoved('An existing remote branch requires an eligible PR before its candidate can change');
        }
        const locallyCommitted = candidate.head === (worktree.current?.() ?? worktree.initial.head);
        const published = locallyCommitted && !needsBinding ? candidate : worktree.materialize(candidate, approvedEvidence);
        if (worktree.publicationEvidence && worktree.publicationEvidence(published.head) !== approvedEvidence) {
          throw new Error('Published candidate does not contain the verified PR evidence');
        }
        if (previous && previous !== published.head && !worktree.contains(previous, published.head)) {
          throw new Error('Repair does not preserve the remote PR head');
        }
        // Keep a clean local repair SHA before an ambiguous network write.
        worktree.acceptPublished(published);
        if (number && evidenceHash(await inspect(previous)) !== evidenceHash(active)) {
          throw new StaleEvidence('PR evidence changed just before pushing a repair');
        }
        if (!number && (await matchingPulls()).length) {
          throw new CandidateMoved('A PR opened on the delivery branch before publication');
        }
        try {
          push(worktree.cwd, repo, branch, published.head, previous);
        } catch (error) {
          let remote;
          try {
            remote = await branchHead();
          } catch {
            throw error;
          }
          if (remote !== published.head) {
            if (remote !== previous) throw new CandidateMoved('PR branch changed before its update');
            throw error;
          }
        }
        previous = published.head;
        pin.head = previous;
      }
      if (!number) await openDraft(reviewedBody);
      await baseCurrent();
      const pull = await inspect(previous);
      pin.pr = number;
      if (pull.body !== reviewedBody) throw new StaleEvidence('PR evidence changed during publication');
      reviewedEvidence = evidenceHash(pull);
      return { candidate: { ...candidate, head: previous }, pull };
    },
    async protectedCI(head, { attempts = 24, draft } = {}) {
      let last = 'checks-pending';
      for (let attempt = 0; attempt < attempts; attempt++) {
        await baseCurrent();
        const pull = await inspect(head);
        if (evidenceHash(pull) !== reviewedEvidence || (draft !== undefined && Boolean(pull.draft) !== draft)) {
          throw new StaleEvidence('Protected PR evidence changed during CI');
        }
        const status = await requiredCI(request, api, pull, base, head, reviewedEvidence);
        last = status.status;
        if (!waitingCI(last)) {
          await baseCurrent();
          const latest = await inspect(head);
          if (evidenceHash(latest) !== reviewedEvidence || Boolean(latest.draft) !== Boolean(pull.draft)) {
            throw new StaleEvidence('Protected PR evidence changed during CI');
          }
          return last;
        }
        if (attempt + 1 < attempts) await wait(15_000);
      }
      return last;
    },
    async assertPublished(head) {
      if (!number || previous !== head) throw new CandidateMoved('No current published candidate');
      await baseCurrent();
      const pull = await inspect(head);
      if (evidenceHash(pull) !== reviewedEvidence) throw new StaleEvidence('PR evidence changed after review');
    },
    async receipt(head) {
      await baseCurrent();
      const pull = await inspect(head);
      if (evidenceHash(pull) !== reviewedEvidence) throw new StaleEvidence('PR evidence changed after review');
      const path = api + '/pulls/' + number + '/reviews';
      const body = reviewRecord(head, base, reviewedEvidence);
      let review;
      try {
        ({ data: review } = await request(path, { commit_id: head, event: 'COMMENT', body }));
        if (!Number.isSafeInteger(review?.id) || review.id < 1) {
          throw new Error('GitHub did not record the two-bot review');
        }
      } catch (error) {
        review = undefined;
        try {
          for (let page = 1; !review; page++) {
            const { data, more } = await request(path + '?per_page=100&page=' + page);
            review = data.find(row => row.user?.id === owner.id && row.commit_id === head
              && row.state === 'COMMENTED' && row.body === body && Number.isSafeInteger(row.id) && row.id > 0);
            if (!more) break;
          }
        } catch {
          throw error;
        }
        if (!review) throw error;
      }
      try {
        await baseCurrent();
        const recorded = await inspect(head);
        if (evidenceHash(recorded) !== reviewedEvidence) throw new StaleEvidence('PR evidence changed while recording the review');
      } catch (error) {
        await request(path + '/' + review.id,
          { body: '현재 PR과 검수 근거의 일치를 확인할 수 없어 이 검수 기록은 효력을 잃었습니다.' }, 'PUT');
        throw error;
      }
      return { evidence: reviewedEvidence, review: review.id };
    },
  };
}

async function requiredCI(request, api, pull, base, head, evidence, completedBy, requireIndependent = false) {
  const pr = pull.number;
  const applicable = [];
  for (let page = 1; ; page++) {
    const { data, more } = await request(api + '/actions/runs?event=pull_request&per_page=100&head_sha=' + head + '&page=' + page);
    applicable.push(...data.workflow_runs.filter(run =>
      run.head_sha === head && run.head_branch === pull.head.ref
      && run.pull_requests?.some(item => item.number === pr && item.base?.ref === 'main'
        && item.base.sha === base && item.head?.sha === head)));
    if (!more) break;
  }
  applicable.sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at)
    || (right.run_number ?? 0) - (left.run_number ?? 0)
    || (right.id ?? 0) - (left.id ?? 0));
  const verifyRun = applicable.find(run => run.path === '.github/workflows/verify.yml');
  const completedInTime = run => !completedBy || (run.status === 'completed'
    && Date.parse(run.updated_at) < Date.parse(completedBy));
  if (verifyRun && !completedInTime(verifyRun)) return { status: 'ci-evidence-missing' };
  if (verifyRun?.status === 'completed' && verifyRun.conclusion !== 'success') {
    return { status: 'ci-failed' };
  }
  if (verifyRun?.conclusion !== 'success') {
    return { status: 'checks-pending' };
  }
  const expectedReview = 'Reviewed PR body ' + evidence + ' state ' + (pull.draft ? 'draft' : 'ready');
  const evidenceRuns = applicable.filter(run => run.path === '.github/workflows/pr-review.yml');
  for (const run of evidenceRuns) {
    if (!completedInTime(run)) return { status: 'ci-evidence-missing' };
    if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return { status: 'ci-evidence-missing' };
    const { data: jobs } = await request(api + '/actions/runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs');
    const job = jobs.jobs.find(candidate => candidate.name === 'review');
    const steps = job?.steps ?? [];
    const fingerprint = steps.find(step => step.name.startsWith('Reviewed PR body ') && step.conclusion === 'success');
    if (!fingerprint) {
      if (run.status !== 'completed') return { status: 'checks-pending' };
      // The newest identified result takes precedence. An unlinked result cannot prove which body ran.
      return { status: 'ci-evidence-missing' };
    }
    if (fingerprint.name !== expectedReview) return { status: 'checks-pending' };
    if (run.status !== 'completed' || job.status !== 'completed') return { status: 'checks-pending' };
    if (run.conclusion !== 'success' || job.conclusion !== 'success') return { status: 'ci-failed' };
    if (requireIndependent && !steps.some(step => step.name === lowRiskStep && step.conclusion === 'success')) {
      return { status: 'independent-acceptance-missing' };
    }
    return { status: 'ci-passed' };
  }
  return { status: 'checks-pending' };
}

export async function checkMergeReadiness({ repo, pr, base, head, evidence, review, confirmOnly = false }, request = githubRequest()) {
  if (!repository.test(repo) || !Number.isSafeInteger(pr) || pr < 1 || !sha.test(base) || !sha.test(head) || !Number.isSafeInteger(review) || review < 1 || !/^[a-f0-9]{64}$/.test(evidence)) {
    throw new Error('Invalid review receipt');
  }
  const api = '/repos/' + repo;
  const path = api + '/pulls/' + pr;
  function assertIdentity(data) {
    if (data.base.repo.full_name !== repo || data.base.ref !== 'main'
      || data.head.sha !== head || data.head.repo?.full_name !== repo) throw new Error('Review receipt is stale');
  }
  const getReviewRecord = async () => {
    const [reviewer, posted] = await Promise.all([request('/user'), request(path + '/reviews/' + review)]);
    return posted.data.user?.id === reviewer.data.id && posted.data.commit_id === head
      && posted.data.state === 'COMMENTED' && posted.data.body === reviewRecord(head, base, evidence)
      ? posted.data : null;
  };
  const observeMerge = async pull => {
    assertIdentity(pull);
    if (!pull.merged || !sha.test(pull.merge_commit_sha)) throw new Error('GitHub merge could not be confirmed');
    const mergedAt = Date.parse(pull.merged_at);
    const updatedAt = Date.parse(pull.updated_at);
    const reviewRecordTime = Date.parse((await getReviewRecord())?.submitted_at);
    const sameEvidence = Number.isFinite(updatedAt) && updatedAt <= mergedAt && evidenceHash(pull) === evidence;
    if (sameEvidence && Number.isFinite(mergedAt) && reviewRecordTime === mergedAt) {
      return { status: 'manual-merge-timing-ambiguous', sha: pull.merge_commit_sha };
    }
    if (!sameEvidence || !Number.isFinite(mergedAt) || !(reviewRecordTime < mergedAt)
      || (await requiredCI(request, api, pull, base, head, evidence, pull.merged_at)).status !== 'ci-passed') {
      return { status: 'manual-merge-unverified', sha: pull.merge_commit_sha };
    }
    const [reviewed, landed] = await Promise.all([head, pull.merge_commit_sha].map(sha => request(api + '/git/commits/' + sha)));
    const reviewedTreeMatches = reviewed.data.tree.sha === landed.data.tree.sha;
    return { status: reviewedTreeMatches ? 'manual-merge-observed' : 'manual-merge-mismatch',
      sha: pull.merge_commit_sha, reviewedTreeMatches };
  };
  const sameCandidate = data => data.state === 'open' && data.base.repo.full_name === repo
    && data.base.ref === 'main' && data.base.sha === base && data.head.sha === head
    && data.head.repo?.full_name === repo;
  const refreshStatus = data => {
    if (!sameCandidate(data)) return 'candidate-moved';
    if (evidenceHash(data) !== evidence) return 'stale-review';
    return null;
  };
  const { data: initial } = await request(path);
  if (initial.merged) return observeMerge(initial);
  if (confirmOnly) return { status: initial.state === 'closed' ? 'closed' : 'checks-pending' };
  const initialStatus = refreshStatus(initial);
  if (initialStatus) return { status: initialStatus };
  const targetUnchanged = async () => (await request(api + '/git/ref/heads/main')).data.object.sha === base;
  if (!await targetUnchanged()) return { status: 'candidate-moved' };
  const pull = initial;
  if (pull.draft && !managedDraft(pull)) return { status: 'manual-draft' };
  if (!await getReviewRecord()) return { status: 'review-record-required' };
  const files = [];
  for (let page = 1; ; page++) {
    const { data: rows, more } = await request(path + '/files?per_page=100&page=' + page);
    files.push(...rows);
    if (!more) break;
  }
  if (files.length !== pull.changed_files) throw new Error('Incomplete PR file list');
  const risk = reviewRisk(files, isSensitive);
  if (risk === 'high') return { status: 'owner-required' };
  if (risk !== 'low') return { status: 'human-review-required' };
  if (!managedDraft(pull) && pull.mergeable_state !== 'clean') return { status: 'checks-pending' };
  const ci = await requiredCI(request, api, pull, base, head, evidence, undefined, true);
  if (ci.status !== 'ci-passed') return ci;
  if (!await getReviewRecord()) return { status: 'review-record-required' };
  const { data: snapshot } = await request(path);
  const finalStatus = refreshStatus(snapshot);
  if (finalStatus) return { status: finalStatus };
  if (Boolean(snapshot.draft) !== Boolean(pull.draft)) return { status: 'checks-pending' };
  const latestCI = await requiredCI(request, api, snapshot, base, head, evidence, undefined, true);
  if (latestCI.status !== 'ci-passed') return latestCI;
  if (!await getReviewRecord()) return { status: 'review-record-required' };
  if (!await targetUnchanged()) return { status: 'candidate-moved' };
  const { data: confirmed } = await request(path);
  const confirmedStatus = refreshStatus(confirmed);
  if (confirmedStatus) return { status: confirmedStatus };
  if (Boolean(confirmed.draft) !== Boolean(snapshot.draft)) return { status: 'checks-pending' };
  // GitHub cannot make a draft ready conditionally on the reviewed SHA and body.
  if (managedDraft(confirmed)) return { status: 'draft-reviewed' };
  if (confirmed.mergeable_state !== 'clean') return { status: 'checks-pending' };
  // GitHub's PR merge endpoint can pin the head SHA, but cannot pin the target branch.
  // Leave the verified PR ready for the maintainer instead of writing to a mutable target.
  return { status: 'ready-to-merge' };
}

export async function resumeMerge(receipt, { merge = checkMergeReadiness, delay = wait, attempts = 24 } = {}) {
  if (receipt.status !== 'verified') throw new Error('A verified two-bot receipt is required');
  let result = { status: 'checks-pending' };
  for (let attempt = 0; attempt < attempts; attempt++) {
    result = await merge(receipt);
    if (!waitingCI(result.status)) return result;
    if (attempt + 1 < attempts) await delay(15_000);
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [receiptFile, ...extra] = process.argv.slice(2);
  try {
    if (!receiptFile || extra.length) throw new Error('Usage: node scripts/review-delivery.mjs VERIFIED_RECEIPT.json');
    const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
    const result = await resumeMerge(receipt);
    console.log(JSON.stringify(result));
    if (!['draft-reviewed', 'ready-to-merge', 'manual-merge-observed'].includes(result.status)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
