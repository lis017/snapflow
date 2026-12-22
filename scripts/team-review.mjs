import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scanner = fileURLToPath(new URL('./TransactionPolicy.java', import.meta.url));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
const revision = (cwd, ref) => git(cwd, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
const shaPattern = /^[0-9a-f]{40}$/;

function changedRanges(cwd, base, head, path) {
  return [...git(cwd, 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--unified=0', base, head, '--', path)
    .matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)]
    .map(([, line, count]) => [Number(line), Number(count ?? 1)])
    .filter(([, count]) => count > 0);
}

export function teamReview(cwd, baseRef, headRef) {
  const base = revision(cwd, baseRef);
  const head = revision(cwd, headRef);
  const files = git(cwd, 'diff', '--name-only', '-z', '--no-renames', '--diff-filter=AMT', base, head, '--')
    .split('\0').filter(path => path.startsWith('backend/src/main/java/') && path.endsWith('.java'));
  const findings = [];
  if (files.length) {
    const scratch = mkdtempSync(join(tmpdir(), 'snapflow-team-policy-'));
    try {
      const sources = files.map((path, index) => {
        const destination = join(scratch, index + '.java');
        writeFileSync(destination, git(cwd, 'show', head + ':' + path));
        return destination;
      });
      const java = process.env.JAVA_HOME
        ? join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : 'java';
      const output = execFileSync(java, [scanner, ...sources], { encoding: 'utf8', windowsHide: true });
      const ranges = files.map(path => changedRanges(cwd, base, head, path));
      for (const line of output.trim().split(/\r?\n/).filter(Boolean)) {
        const [file, p, start, end, annotationStart, annotationEnd, receiver, operation] = line.split('\t');
        const index = Number(file.replace(/\.java$/, ''));
        const intersects = (from, to) => ranges[index].some(([line, count]) => line <= Number(to) && line + count - 1 >= Number(from));
        if (intersects(start, end) || intersects(annotationStart, annotationEnd)) {
          findings.push({ severity: Number(p), path: files[index], line: Number(start), receiver, operation });
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  return { base, head, javaFiles: files.length, findings, blocked: findings.some(row => row.severity <= 1) };
}

export function reviewPacket({ head, body }, team) {
  const missing = [];
  if (!shaPattern.test(head) || team.head !== head) missing.push('팀 검수와 PR의 후보 SHA가 다름');
  if (team.blocked) missing.push('팀 검수 P0/P1 미해결');
  const sections = [
    ['핵심 판단과 근거', /(?:근거|대안|이유|선택)/],
    ['변경 사항과 전후 비교', /(?:통과|실패|측정|확인|재현|Before|After)/i],
    ['검증과 사용자 재확인', /(?:통과|실패|대기|미해당|재현|확인|https:\/\/)/],
  ];
  for (const [title, signal] of sections) {
    const block = (body ?? '').replace(/<!--[\s\S]*?-->/g, '').split(/^## /m)
      .find(section => section.split(/\r?\n/, 1)[0].includes(title));
    const content = block?.split(/\r?\n/).slice(1).join('\n') ?? '';
    const statements = content.split(/\r?\n/).filter(line => /^\s*-\s+\S/.test(line)
      && !/^\s*-\s+(선택한 방식과 판단 근거|검토한 대안과 포기한 이유|이번 범위에서 미룬 내용이나 감수한 비용|변경한 동작|핵심 수용 기준과 검증 결과|재현 명령 또는 CI 결과|배포 확인과 롤백 조건 \(필요한 경우\)|사용자 재확인 \(확인 내용 또는 대기\))\s*$/.test(line));
    if (!statements.some(line => signal.test(line))) missing.push(title + '의 실제 기록 누락');
  }
  return { head, readyForHuman: missing.length === 0, missing };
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
    const rows = report.findings.map(row => `- P${row.severity} \`${row.path}:${row.line}\` ${row.receiver}.${row.operation}`);
    summary(['### Team policy', `Candidate \`${report.head}\``, ...rows, '- P3 범위는 변경된 Java의 직접 호출입니다.'].join('\n'));
    if (process.env.TEAM_REVIEW_RESULT) writeFileSync(process.env.TEAM_REVIEW_RESULT, JSON.stringify(report) + '\n');
    if (report.blocked) process.exitCode = 1;
  } else {
    const event = JSON.parse(readFileSync(first, 'utf8'));
    const team = JSON.parse(readFileSync(second, 'utf8'));
    const report = reviewPacket({ head: event.pull_request.head.sha, body: event.pull_request.body }, team);
    summary(['### PR review packet', `Candidate \`${report.head}\``,
      ...(report.readyForHuman ? ['- 판단·검증 기록이 있어 최종 검토할 수 있습니다.'] : report.missing.map(item => '- ' + item))].join('\n'));
    if (!report.readyForHuman) process.exitCode = 1;
  }
}
