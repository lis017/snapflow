export const editorPath = 'frontend/src/Dashboard.tsx';
export const nameAutocompleteTicket = 'name-autocomplete-off';
export const criteria = [
  { id: 'create', expected: '390px 모바일 화면에서 등록한 체험단이 목록에 표시됨' },
  { id: 'concurrent-replay', expected: '더블클릭은 한 번 제출하며 같은 POST를 병렬로 전송해도 저장 1건, 응답 ID 동일' },
  { id: 'key-conflict', expected: '같은 키로 다른 입력을 보내면 HTTP 409' },
  { id: 'edit', expected: '상태와 방문일을 수정하면 서버 저장값 및 화면에 반영됨' },
  { id: 'schedule', expected: '변경한 날짜에만 월간 일정 한 건 표시' },
];

export function editorOnly(original, diff) {
  const source = original.split(/\r?\n/);
  const start = source.findIndex(line => line.startsWith('function CampaignForm(')) + 1;
  const end = source.findIndex((line, index) => index >= start && line === '}') + 1;
  const hunks = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)];
  return start > 0 && end > start && hunks.length > 0 && hunks.every(hunk => {
    const first = Number(hunk[1]);
    const count = Number(hunk[2] ?? 1);
    return first > start && first + Math.max(count - 1, 0) < end;
  });
}

export function reviewEvidence(verification, exitCode, ticket) {
  const empty = criteria.map(c => ({ ...c, status: 'not_run' }));
  if (!Array.isArray(verification?.checks) || !Array.isArray(verification?.startedChecks) ||
      !Array.isArray(verification?.stages)) {
    return { decision: 'reverify', evidence: empty, reason: '현재 실행에서 판정 가능한 검증 결과를 읽지 못했습니다.' };
  }
  const { checks, startedChecks, stages } = verification;
  if (!checks.every(line => typeof line === 'string' && line.startsWith('PASS '))) {
    return { decision: 'reverify', evidence: empty, reason: '수용 결과의 형식이 올바르지 않습니다.' };
  }
  const browser = stages.find(stage => stage.name === 'browser-registration');
  const validOrder = startedChecks.every((id, i) => criteria[i]?.id === id);
  const common = stages.some(stage => stage.name === 'common-checks' && stage.passed);
  const passed = exitCode === 0 && verification.status === 'passed' && browser?.passed && common &&
    validOrder && checks.length === criteria.length && startedChecks.length === criteria.length &&
    (!ticket || verification.ticketCheck === 'passed');
  const failedCheck = exitCode === 1 && verification.status === 'failed' && browser?.passed === false && common &&
    validOrder && startedChecks.length === checks.length + 1;
  if (!passed && !failedCheck) {
    return { decision: 'reverify', evidence: empty, reason: '빌드·기동 실패 또는 불완전한 실행입니다. 기능 판정 전에 재검증이 필요합니다.' };
  }
  const evidence = criteria.map((criterion, i) => ({
    ...criterion,
    status: i < checks.length ? 'passed' : i === checks.length && failedCheck ? 'failed' : 'not_run',
    ...(i < checks.length && { observed: String(checks[i]).slice(5, 255) }),
  }));
  return {
    decision: passed ? 'ready' : 'repair',
    evidence,
    reason: passed ? '공통 검증과 다섯 수용 기준을 통과했습니다.' :
      `${criteria[checks.length].expected} 수용 조건이 중단됐습니다.`,
  };
}

export function checkReceipt(receipt, snapshot) {
  const same = receipt?.version === 1 && receipt.fingerprint === snapshot.fingerprint && receipt.base === snapshot.base;
  const shape = Array.isArray(receipt?.evidence) && receipt.evidence.length === criteria.length &&
    receipt.evidence.every((row, i) => row?.id === criteria[i].id && ['passed', 'failed', 'not_run'].includes(row.status));
  const ready = receipt?.decision === 'ready' && !snapshot.outside.length && shape &&
    receipt.evidence.every(row => row.status === 'passed') && (!snapshot.ticket || receipt.ticketEvidence?.status === 'passed');
  const held = ['manual', 'reverify'].includes(receipt?.decision) && shape;
  const repair = receipt?.decision === 'repair' && !snapshot.outside.length && shape &&
    receipt.evidence.some(row => row.status === 'failed');
  if (same && (ready || held || repair)) return receipt;
  return { decision: 'reverify', evidence: [], reason: '현재 후보와 일치하는 검증 기록이 없습니다.' };
}
