import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewDecision, severityLabels } from './review-severity.mjs';

const scanner = fileURLToPath(new URL('./TransactionPolicy.java', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
const revision = (cwd, ref) => git(cwd, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
const shaPattern = /^[0-9a-f]{40}$/;

function changedRanges(cwd, base, head, path) {
  return [...git(cwd, 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--unified=0', base, head, '--', path)
    .matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)]
    .map(([, line, count]) => [Number(line), Number(count ?? 1)]);
}

export function teamReview(cwd, baseRef, headRef) {
  const base = revision(cwd, baseRef);
  const head = revision(cwd, headRef);
  const files = git(cwd, 'diff', '--name-only', '-z', '--no-renames', '--diff-filter=AMT', base, head, '--')
    .split('\0').filter(path => path.startsWith('backend/src/main/java/') && path.endsWith('.java'));
  const findings = [];
  const observations = [];
  if (files.length) {
    const scratch = mkdtempSync(join(tmpdir(), 'snapflow-team-policy-'));
    try {
      const ranges = files.map(path => changedRanges(cwd, base, head, path));
      const writeCandidate = (index, kind, commit) => {
        const destination = join(scratch, kind + index + '.java');
        writeFileSync(destination, git(cwd, 'show', commit + ':' + files[index]));
        return destination;
      };
      const sources = files.flatMap((_, index) => [
        writeCandidate(index, 'candidate-', head),
        ...(ranges[index].some(([, count]) => count === 0) ? [writeCandidate(index, 'base-', base)] : []),
      ]);
      const java = process.env.JAVA_HOME
        ? join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : 'java';
      const output = execFileSync(java, [scanner, ...sources], { encoding: 'utf8', windowsHide: true });
      const existing = new Map();
      const candidateRows = [];
      for (const line of output.trim().split(/\r?\n/).filter(Boolean)) {
        const [file, p, start, end, annotationStart, annotationEnd, declarationStart, declarationEnd,
          receiver, operation, context, root] = line.split('\t');
        const [, kind, number] = /^(base|candidate)-(\d+)\.java$/.exec(file);
        const index = Number(number);
        const key = [index, context, root, p, receiver, operation].join('\0');
        if (kind === 'base') existing.set(key, (existing.get(key) ?? 0) + 1);
        else candidateRows.push({ index, key, p, start, end, annotationStart, annotationEnd, declarationStart,
          declarationEnd, receiver, operation });
      }
      for (const row of candidateRows) {
        const { index, key, p, start, end, annotationStart, annotationEnd, declarationStart, declarationEnd, receiver, operation } = row;
        const oldCount = existing.get(key) ?? 0;
        if (oldCount > 0) existing.set(key, oldCount - 1);
        const intersects = (from, to) => ranges[index].some(([line, count]) =>
          count > 0 && line <= Number(to) && line + count - 1 >= Number(from));
        const introducedByDeletion = oldCount === 0 && ranges[index].some(([, count]) => count === 0);
        if (introducedByDeletion || intersects(start, end) || intersects(annotationStart, annotationEnd)
          || intersects(declarationStart, declarationEnd)) {
          const location = { path: files[index], line: Number(start), receiver, operation };
          if (p === '2') observations.push(location);
          else findings.push({ severity: Number(p), ...location });
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  return { base, head, javaFiles: files.length, findings, observations, ...reviewDecision(findings) };
}

export function reviewPacket({ head, body }, team) {
  const missing = [];
  if (!shaPattern.test(head) || team.head !== head) missing.push('팀 검수와 PR의 후보 SHA가 다름');
  if (team.blocked) missing.push('팀 검수 P0/P1 미해결');
  const sections = (body ?? '').replace(/<!--[\s\S]*?-->/g, '').split(/^## /m)
    .map(section => section.split(/\r?\n/));
  const lines = title => sections.find(([heading]) => heading.includes(title))?.slice(1) ?? [];
  const decisions = lines('핵심 판단과 근거');
  if (!decisions.some(line => /^\s*-\s+/.test(line) && /(?:근거|대안|이유|선택)/.test(line)
    && !/^\s*-\s+(선택한 방식과 판단 근거|검토한 대안과 포기한 이유)\s*$/.test(line))) {
    missing.push('핵심 판단과 근거의 실제 기록 누락');
  }
  const comparison = lines('변경 사항과 전후 비교');
  const dataRow = line => {
    if (!/^\s*\|/.test(line)) return false;
    const [check, before, after] = line.trim().split('|').slice(1).map(cell => cell.trim());
    return [check, before, after].every(cell => cell && !/^[:\s-]+$/.test(cell))
      && !(before.toLowerCase() === 'before' && after.toLowerCase() === 'after');
  };
  if (!comparison.some(line => dataRow(line) || (/^\s*-\s+/.test(line) && /(?:측정|비교|재현|Before|After)/i.test(line)))) {
    missing.push('전후 비교 또는 미측정 사유 누락');
  }
  const verification = lines('검증과 사용자 재확인');
  const states = verification.flatMap(line => {
    const state = /^\s*-\s+수용 검증:\s*(통과|실패|대기)\s*$/.exec(line)?.[1];
    return state ? [state] : [];
  });
  if (states.length !== 1 || states[0] !== '통과') missing.push('현재 후보의 수용 검증 통과 기록 누락');
  if (!verification.some(line => /^\s*-\s+재현:\s+\S/.test(line) && !line.includes('실행한 명령 또는 현재 후보의 CI 결과 위치'))) {
    missing.push('재현 명령 또는 검증 결과 위치 누락');
  }
  const findings = team.head === head ? (team.findings ?? []) : [];
  const decision = reviewDecision(findings);
  const blocked = missing.length > 0;
  const label = blocked && decision.severity === null ? '검증 실패' : decision.label;
  return { head, readyForHuman: !blocked, missing, findings, ...decision, label, blocked };
}

function decisionTitle({ severity, label }) {
  return severity === null ? label : `P${severity} ${label}`;
}

function summary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, first, second, ...extra] = process.argv.slice(2);
  if (!first || !second || extra.length || !['team', 'packet'].includes(mode)) {
    throw new Error('Usage: node scripts/team-review.mjs team BASE HEAD | packet EVENT_JSON TEAM_JSON');
  }
  if (mode === 'team') {
    const report = teamReview(process.cwd(), first, second);
    const rows = report.findings.map(row => `- P${row.severity} ${severityLabels[row.severity]} \`${row.path}:${row.line}\` ${row.receiver}.${row.operation}`);
    const notes = report.observations.map(row => `- 참고 \`${row.path}:${row.line}\` ${row.receiver}.${row.operation}의 트랜잭션 내 실행 여부 확인 필요`);
    summary(['### Team policy', `Candidate \`${report.head}\``, decisionTitle(report),
      ...rows, ...notes, '- 검사 범위는 변경된 Java의 직접 호출입니다.'].join('\n'));
    if (process.env.TEAM_REVIEW_RESULT) writeFileSync(process.env.TEAM_REVIEW_RESULT, JSON.stringify(report) + '\n');
    if (report.blocked) process.exitCode = 1;
  } else {
    const event = JSON.parse(readFileSync(first, 'utf8'));
    const team = JSON.parse(readFileSync(second, 'utf8'));
    const report = reviewPacket({ head: event.pull_request.head.sha, body: event.pull_request.body }, team);
    summary(['### PR review packet', `Candidate \`${report.head}\``, decisionTitle(report),
      ...(report.readyForHuman ? ['- 판단·검증 기록이 있어 최종 검토할 수 있습니다.'] : report.missing.map(item => '- ' + item))].join('\n'));
    if (!report.readyForHuman) process.exitCode = 1;
  }
}
