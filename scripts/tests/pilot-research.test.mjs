import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../pilot-research.mjs', import.meta.url));
const isolatedEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !key.toUpperCase().startsWith('PILOT_RESEARCH_TRACE')));

test('grounds each observation and retries held notes without emitting user content', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pilot-research-test-'));
  try {
    const input = join(workspace, 'pilot-input.json');
    const report = join(workspace, 'pilot-report.json');
    const retry = join(workspace, 'pilot-retry.json');
    const source = '관찰: 합성 사용자 사진 등록을 다시 시도했습니다.\n문제: 방문 일정 변경을 찾기 어렵습니다.';
    const pii = 'fixture@example.test';
    const notes = [
      { id: 'note-1', approved: true, text: source },
      { id: 'note-2', approved: true, text: '요청: 이메일 알림을 ' + pii + '로 보내 주세요.' },
      { id: 'note-3', approved: false, text: '문제: 공개되지 않은 메모입니다.' },
    ];
    const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: isolatedEnv });
    writeFileSync(input, JSON.stringify(notes));
    const first = invoke(input, report);
    assert.equal(first.status, 2, first.stderr);
    assert.equal(first.stdout.includes('합성 사용자'), false);
    assert.equal(first.stdout.includes(pii), false);
    const result = JSON.parse(readFileSync(report, 'utf8'));
    assert.deepEqual(result.receipts, [
      { id: 'note-1', status: 'ready' },
      { id: 'note-2', status: 'held', step: 'redaction' },
      { id: 'note-3', status: 'held', step: 'approval' },
    ]);
    assert.equal(result.findings.flatMap(finding => finding.observations).length, 2);
    for (const { evidence } of result.findings[0].observations) {
      assert.equal(source.slice(evidence.start, evidence.end), evidence.quote);
    }
    assert.match(JSON.stringify(result.summary), /observation:registration/);
    assert.equal(invoke(input, report).status, 1);
    assert.equal(invoke(input, retry, report).status, 1);
    writeFileSync(input, JSON.stringify([
      { id: 'note-2', approved: true, text: '요청: 이메일 알림 시간을 선택하고 싶습니다.' },
      { id: 'note-3', approved: true, text: '문제: 로그인 버튼을 찾기 어렵습니다.' },
    ]));
    const second = invoke(input, retry, report);
    assert.equal(second.status, 0, second.stderr);
    const repaired = JSON.parse(readFileSync(retry, 'utf8'));
    assert.equal(repaired.retryOf, result.runId);
    assert.equal(repaired.findings.length, 2);
    assert.equal(readFileSync(report, 'utf8').includes(pii), false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});


const session = (notes, sources = [
  { id: 'guide-1', approved: true, keywords: ['일정'], text: '일정 변경 경로를 확인한다.' },
  { id: 'goal-1', approved: true, keywords: ['사진'], text: '사진 등록으로 입력 단계를 줄인다.' },
  { id: 'guide-2', approved: false, keywords: ['사진'], text: '사진 등록 미승인 지침이다.' },
  { id: 'guide-3', approved: true, keywords: ['알림'], text: '알림 설정을 확인한다.' },
]) => ({ schema: 2, purpose: '사진 등록 후 일정 변경 경험 확인', sources, notes });
const survey = { id: 'note-1', approved: true, type: 'survey', text: '사진 등록 후 일정 변경이 어려웠습니다.' };
const interview = {
  id: 'note-2', approved: true, type: 'interview',
  text: '진행자: 일정이 어렵다고 답하실 건가요?\r\n참여자:  사진 등록은 쉬웠고 일정 변경이 어려웠습니다.\r\n참여자: 이메일 알림을 확인했습니다.',
};
const privateNote = { id: 'note-3', approved: true, type: 'survey', text: 'fixture@example.test 일정 문의' };

async function withCli(action) {
  const workspace = mkdtempSync(join(tmpdir(), 'pilot-research-structured-'));

  let invocation = 0;
  const execute = async (payload, { prior, traceEnv } = {}) => {
    const input = join(workspace, 'input.json');
    const report = join(workspace, 'report-' + ++invocation + '.json');
    writeFileSync(input, JSON.stringify(payload));
    const child = spawn(process.execPath, [cli, input, report, ...(prior ? [prior] : [])],
      { env: { ...isolatedEnv, ...traceEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    const [status] = await once(child, 'close');
    return { status, stderr, stdout, report,
      data: status !== 1 ? JSON.parse(readFileSync(report, 'utf8')) : null };
  };
  try {
    await action(execute);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

test('classifies a survey and summarizes respondent lines with approved guide and goal receipts', async () => {
  await withCli(async execute => {
    const irrelevant = { id: 'note-4', approved: true, type: 'survey', text: '로그인 버튼을 찾기 어렵습니다.' };
    const run = await execute(session([survey, interview, privateNote, irrelevant]));
    assert.equal(run.status, 2, run.stderr);
    assert.deepEqual(run.data.receipts.map(receipt => receipt.step ?? receipt.status),
      ['ready', 'ready', 'redaction', 'guide']);
    const [surveyFinding, interviewFinding] = run.data.findings;
    assert.deepEqual(surveyFinding.observations[0].labels, ['registration', 'scheduling']);
    assert.deepEqual(surveyFinding.review, { status: 'pending', reasons: ['ambiguous-classification'] });
    assert.deepEqual(surveyFinding.sources.map(evidence => evidence.sourceId), ['guide-1', 'goal-1']);
    assert.deepEqual(interviewFinding.summary.map(({ evidence }) => evidence.line), [2, 3]);
    for (const { paragraph, evidence } of interviewFinding.summary) {
      assert.equal(paragraph, interview.text.slice(evidence.start, evidence.end));
      assert.equal(evidence.sourceId, interview.id);
    }
    assert.doesNotMatch(run.stdout, /fixture@example|어려웠습니다|일정 변경/);
    const retry = await execute(session([{ ...survey, id: 'note-3' }, { ...survey, id: 'note-4' }]), { prior: run.report });
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(retry.data.retryOf, run.data.runId);
    assert.equal((await execute(session([survey]), { prior: run.report })).status, 1);
  });
});

test('keeps absent goals pending and rejects altered citations and irrelevant keyword hints', async () => {
  await withCli(async execute => {
    const input = session([survey], session([]).sources.filter(source => source.id !== 'goal-1'));
    input.sources.push({ id: 'goal-9', approved: true, keywords: ['일정'], text: '사용자가 더 빠른 로그인 기능을 원한다.' });
    const draft = await execute(input);
    assert.equal(draft.status, 0, draft.stderr);
    const [finding] = draft.data.findings;
    assert.deepEqual(finding.review.reasons, ['ambiguous-classification', 'no-matching-goal']);
    const evidence = [...finding.observations.map(item => item.evidence), ...finding.sources];
    const review = { decision: 'approved', reason: 'confirmed', evidence };
    const approved = await execute({ ...input, notes: [{ ...survey, review }] });
    assert.deepEqual(approved.data.findings[0].review,
      { status: 'approved', reason: 'confirmed', origin: 'operator-attested' });
    const rejected = await execute({ ...input, notes: [{ ...survey, review: { ...review, decision: 'rejected' } }] });
    assert.equal(rejected.status, 2);
    assert.equal(rejected.data.receipts[0].step, 'review-rejected');
    const forged = await execute({ ...input, notes: [{ ...survey, review: {
      ...review, evidence: [{ ...evidence[0], quote: '합성 위조 인용' }, ...evidence.slice(1)],
    } }] });
    assert.equal(forged.status, 2);
    assert.equal(forged.data.receipts[0].step, 'review-evidence');
    assert.deepEqual(forged.data.findings, []);
    assert.doesNotMatch(JSON.stringify(forged.data), /합성 위조 인용/);
  });
});

test('sends only anonymous OTLP metadata and preserves reports without usable tracing', async () => {
  await withCli(async execute => {
    const requests = [];
    const server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      requests.push({ body, headers: request.headers, path: request.url, method: request.method });
      switch (requests.length) {
        case 2: response.writeHead(401).end(); break;
        case 3: break; // Deliberately ignore request until the client aborts.
        case 4: response.end('{"partialSuccess":{"rejectedSpans":"1"}}'); break;
        default: response.end('{}');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const traceEnv = { PILOT_RESEARCH_TRACE: 'loopback-fixture',
        PILOT_RESEARCH_TRACE_ORIGIN: 'http://127.0.0.1:' + server.address().port,
        PILOT_RESEARCH_TRACE_SECRET: 'synthetic-auth', PILOT_RESEARCH_TRACE_PROJECT: 'synthetic-project' };
      const disabled = await execute(session([survey]), { traceEnv: { ...traceEnv, PILOT_RESEARCH_TRACE: '' } });
      assert.equal(disabled.status, 0);
      assert.equal(requests.length, 0);
      const wrongMode = await execute(session([survey]), { traceEnv: { ...traceEnv, PILOT_RESEARCH_TRACE: 'enabled' } });
      assert.equal(JSON.parse(wrongMode.stdout).telemetry, 'configuration-rejected');
      assert.equal(requests.length, 0);
      const first = await execute(session([survey, privateNote]), { traceEnv });
      assert.equal(first.status, 2, first.stderr);
      assert.equal(JSON.parse(first.stdout).telemetry, 'sent');
      const request = requests[0];
      assert.equal(request.method, 'POST');
      assert.equal(request.path, '/api/public/otel/v1/traces');
      assert.equal(request.headers.authorization, 'Bearer synthetic-auth');
      assert.equal(request.headers['langfuse-project-id'], 'synthetic-project');
      assert.equal(request.headers['x-langfuse-ingestion-version'], '4');
      assert.doesNotMatch(request.body, /일정|사진|note-1|note-3|guide-1|synthetic-auth|fixture@example/);
      const spans = JSON.parse(request.body).resourceSpans[0].scopeSpans[0].spans;
      const [root, ...children] = spans;
      assert.match(root.traceId, /^[a-f0-9]{32}$/);
      assert.match(root.spanId, /^[a-f0-9]{16}$/);
      assert.deepEqual(children.map(span => span.name), [
        'research.admission', 'research.classify-and-summarize', 'research.select-sources', 'research.validate-and-review',
      ]);
      for (const span of spans) {
        assert.equal(span.traceId, root.traceId);
        assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano));
        assert.deepEqual(span.attributes.map(item => item.key), span === root
          ? ['research.job_id', 'research.state', 'research.note_count', 'research.held_count']
          : ['research.job_id']);
        assert.equal(span.attributes[0].value.stringValue, first.data.runId);
      }
      for (const span of children) assert.equal(span.parentSpanId, root.spanId);
      const retry = await execute(session([{ ...survey, id: 'note-3' }]), { traceEnv, prior: first.report });
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(JSON.parse(retry.stdout).telemetry, 'failed');
      assert.equal(retry.data.retryOf, first.data.runId);
      const retryRoot = JSON.parse(requests[1].body).resourceSpans[0].scopeSpans[0].spans[0];
      assert.equal(retryRoot.attributes.find(item => item.key === 'research.retry_of').value.stringValue, first.data.runId);
      assert.notEqual(retryRoot.traceId, root.traceId);
      for (const expected of ['timeout', 'partial rejection']) {
        const run = await execute(session([survey]), { traceEnv });
        assert.equal(run.status, 0, expected);
        assert.equal(JSON.parse(run.stdout).telemetry, 'failed', expected);
        assert.equal(run.data.findings.length, 1);
      }
    } finally {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});

test('retries a large generated report and refuses falsy prior documents', async () => {
  await withCli(async execute => {
    const line = '참여자: 일정 변경 ' + '가'.repeat(168);
    const notes = Array.from({ length: 49 }, (_, index) => ({
      ...interview, id: 'note-' + (index + 1), text: Array(6).fill(line).join('\n'),
    }));
    const initial = await execute(session([...notes, { ...survey, id: 'note-50', approved: false }]));
    assert.equal(initial.status, 2, initial.stderr);
    assert.ok(Buffer.byteLength(readFileSync(initial.report)) > 256 * 1024);
    const retryInput = session([{ ...survey, id: 'note-50' }]);
    const retry = await execute(retryInput, { prior: initial.report });
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(retry.data.retryOf, initial.data.runId);
    const reviews = new Map(initial.data.findings.map(finding => [finding.id, {
      decision: 'approved', reason: 'confirmed',
      evidence: [...finding.observations.map(row => row.evidence), ...finding.sources],
    }]));
    const reviewInput = session(notes.map(note => ({ ...note, review: reviews.get(note.id) })));
    assert.ok(Buffer.byteLength(JSON.stringify(reviewInput)) > 256 * 1024);
    const reviewed = await execute(reviewInput);
    assert.equal(reviewed.status, 0, reviewed.stderr);
    assert.ok(reviewed.data.findings.every(finding => finding.review.status === 'approved'));
    for (const invalid of [null, false, 0, '', { ...initial.data, runId: [initial.data.runId] }]) {
      writeFileSync(initial.report, JSON.stringify(invalid));
      const bad = await execute(retryInput, { prior: initial.report });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /RETRY_RECEIPT_INVALID/);
    }
  });
});

test('checks late interview evidence, reports segment limits and validates source IDs', async () => {
  await withCli(async execute => {
    const later = { ...interview, text: Array(6).fill('참여자: 사진 등록만 시도했습니다.')
      .concat('참여자: 일정').join('\n') };
    const accepted = await execute(session([later]));
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.data.findings[0].summary.at(-1).evidence.line, 7);
    const normalized = { ...later, text: '참여자: 일정 변경이 어려웠습니다.'.normalize('NFD') };
    const decomposed = await execute(session([normalized]));
    assert.deepEqual(decomposed.data.findings[0].observations[0].labels, ['scheduling']);
    const citation = decomposed.data.findings[0].summary[0].evidence;
    assert.equal(citation.quote, normalized.text.slice(citation.start, citation.end));
    const oversized = { ...later, text: Array(13).fill('참여자: 일정').join('\n') };
    const held = await execute(session([oversized]));
    assert.equal(held.status, 2);
    assert.equal(held.data.receipts[0].step, 'segment-limit');
    const control = await execute(session([{ ...later, text: '참여자: 일정' + String.fromCharCode(1) }]));
    assert.equal(control.data.receipts[0].step, 'redaction');
    const mixedSpeakers = { ...later, text: '참여자: 잘 모르겠습니다.\u2028진행자: 일정 변경은 불편했나요?' };
    const unrelated = await execute(session([mixedSpeakers]));
    assert.equal(unrelated.data.receipts[0].step, 'guide');
    const invalid = await execute(session([later], [{ ...session([]).sources[0], id: ['guide-1'] }]));
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /SOURCE_ID_INVALID/);
  });
});
