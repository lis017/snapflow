export const severityLabels = ['출시 차단·치명적 실패', '긴급 수정', '일반 결함', '영향이 낮은 결함'];

export function reviewDecision(findings) {
  if (findings.length === 0) return { severity: null, label: '통과', blocked: false };
  const severity = findings.reduce((highest, row) => Math.min(highest, row.severity), 3);
  return { severity, label: severityLabels[severity], blocked: severity <= 1 };
}
