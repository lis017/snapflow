export const severityLabels = ['즉시 수정', '수정 필요', '참고', '통과'];

export function reviewDecision(findings) {
  const severity = findings.reduce((highest, row) => Math.min(highest, row.severity), 3);
  return { severity, label: severityLabels[severity], blocked: severity <= 1 };
}
