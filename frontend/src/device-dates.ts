import type { Draft, DraftField } from './api';
import { dateContextFeatures } from './device-date-features.mjs';
import model from './device-date-model.json' with { type: 'json' };

export const MAX_DEVICE_SOURCE_LENGTH = 6000;

const cues = {
  visitDate: '방문(?:\\s*(?:예정|예약|약속))?\\s*(?:날짜|일)',
  reviewDueDate: '(?:리뷰|후기)(?:\\s*(?:작성|제출|등록))?\\s*(?:마감(?:\\s*(?:날짜|일))?|기한)',
  reapplyDate: '(?:재신청|재지원)\\s*가능\\s*(?:날짜|일)',
};
type Role = keyof typeof cues;
const roles = Object.keys(cues) as Role[];
const endOfStatement = '[.!]?\\s*$';
const confirmation = '(?:잡혔어요|정했습니다|정해졌습니다|배정됐습니다|확정되었습니다|확정됐습니다|확정합니다)';
const dateEnding = new RegExp('^\\s*(?:입니다|로\\s*' + confirmation + ')?' + endOfStatement, 'u');
const listStart = '^\\s*(?:[-*•]\\s*)?';
const patterns = roles.map((role) => {
  const cue = '(?<![\\p{L}\\p{N}])(?:' + cues[role] + ')';
  return {
    role,
    anywhere: new RegExp(cue + '(?:입니다|은|는|이|가|을|를|로|과|와)?(?![\\p{L}\\p{N}])', 'u'),
    before: new RegExp(listStart + cue + '(?:은|는|이|가)?\\s*[:：]?\\s*$', 'u'),
    after: new RegExp('^\\s*(?:은|는|이|가)?\\s*' + cue
      + '\\s*(?:입니다|로\\s*' + confirmation + ')' + endOfStatement, 'u'),
  };
});
const partialDate = /(?<![0-9])(?:[0-9]{1,2}[ \t]*월[ \t]*[0-9]{1,2}[ \t]*일|[0-9]{1,2}[./-][0-9]{1,2})(?![0-9])/g;
const absoluteDate = /(?<![0-9-])(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}년[ \t]*[0-9]{1,2}월[ \t]*[0-9]{1,2}일)(?![0-9-])/g;
const uncertain = /또는|혹은|이나|및|부터|사이|[~～–—/]|취소|변경\s*전|변경\s*가능|미정|예시|후보|택[일1]|아닌|아니|제외|연기|무효|이었다|었으나|않|없|못\s*정|확정\s*전|보류|인가요|\?/;
const standaloneDate = new RegExp(listStart + '$', 'u');
const reservationDay = /방문\s*예약\s*(?:날짜|일)/u;
const explicitlyScheduled = new RegExp('^\\s*로\\s*' + confirmation + endOfStatement, 'u');
const correction = /취소|정정|변경|연기|무효|새\s*(?:일정|날짜)|불가|중\s*결정|임시|보류|미정|미확정|확정\s*전|잠정|가안|예상|조율|않|아니|아닌|아닙|없|제외|예시|후보|추후/;
const dateLike = /[0-9]{4}[-./년]|[0-9]{1,2}\s*(?:[월일]|[./-]\s*[0-9]{1,2})|오늘|내일|모레|이번\s*주|다음\s*주|요일/;
const alternate = /^\s*(?:또는|혹은|아니면|[~～–—]|[-−]\s*(?=[0-9]))/;
const neutralLine = /^(?:(?:안녕하세요|감사합니다|고맙습니다|이상입니다|(?:체험단\s*)?(?:안내|공지)입니다)[.!]?)?$/;

function classify(before: string, after: string) {
  const totals = model.roles.map(() => 0);
  const weights: Record<string, number[]> = model.weights;
  for (const feature of dateContextFeatures(before, after)) {
    const scores = weights[feature];
    if (!scores) continue;
    for (const [index, score] of scores.entries()) totals[index] += score;
  }
  const [best, next] = totals.map((score, index) => ({ score, role: model.roles[index] }))
    .sort((first, second) => second.score - first.score);
  return best.score - next.score >= 24 ? best.role : null;
}

function canonicalDate(evidence: string) {
  const parts = evidence.match(/[0-9]+/g);
  if (!parts || Number(parts[0]) < 1000) return null;
  const iso = parts.map((part) => part.padStart(2, '0')).join('-');
  const utc = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(utc.valueOf()) && utc.toISOString().startsWith(iso + 'T') ? iso : null;
}

export function deviceDraft(source: string): Draft | null {
  if (source.length > MAX_DEVICE_SOURCE_LENGTH || correction.test(source)) return null;
  const blank = { value: null, evidence: null };
  const fields: Record<Role, DraftField> = { visitDate: blank, reviewDueDate: blank, reapplyDate: blank };
  const blocked = new Set<Role>();
  for (const clause of source.split(/[\r\n;；]+/u)) {
    if (alternate.test(clause)) return null;
    const mentioned = patterns.filter(({ anywhere }) => anywhere.test(clause));
    const hasDate = dateLike.test(clause);
    if (!mentioned.length) {
      if (!neutralLine.test(clause.trim())) return null;
      continue;
    }
    if (!hasDate || uncertain.test(clause) || mentioned.length !== 1) return null;
    const [{ role, before: left, after: right }] = mentioned;
    const absolute = [...clause.matchAll(absoluteDate)];
    const matches = absolute.length ? absolute : [...clause.matchAll(partialDate)];
    if (matches.length !== 1) return null;
    const [{ 0: evidence, index }] = matches;
    const before = clause.slice(0, index);
    const after = clause.slice(index + evidence.length);
    const supported = reservationDay.test(clause)
      ? left.test(before) && explicitlyScheduled.test(after)
      : (left.test(before) && dateEnding.test(after)) || (standaloneDate.test(before) && right.test(after));
    if (dateLike.test(before) || dateLike.test(after) || !supported) return null;
    if (!absolute.length || classify(before, after) !== role) {
      blocked.add(role);
      continue;
    }
    const value = canonicalDate(evidence);
    if (!value) return null;
    if (fields[role].value !== null && fields[role].value !== value) blocked.add(role);
    fields[role] = { value, evidence };
  }
  for (const role of blocked) fields[role] = blank;
  return roles.some((role) => fields[role].value !== null) ? { name: blank, status: blank, ...fields } : null;
}
