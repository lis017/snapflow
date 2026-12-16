import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const java = 'backend/src/main/java/com/aiworkscheduler/';
const tests = 'backend/src/test/java/com/aiworkscheduler/';

// A range includes its start and excludes its end. null means the whole file.
const tasks = {
  'statistics-month': {
    brief: '서울 시간의 월 경계에 등록한 캠페인 집계를 변경·검토한다. 사용자 격리, 등록일 미기록 처리, 상태별 합계를 보존한다.',
    test: 'SchedulerApplicationTests#statisticsUsesSeoulMonthAndKeepsUnknownDatesOutOfMonthlyCount',
    files: [
      [java + 'campaign/CampaignStore.java', [['    Statistics statistics(', '    Campaign insert(']]],
      [java + 'campaign/CampaignController.java', [['    @GetMapping("/statistics")', '    private void validateDates('], ['    private void validateDate(', '    private void addEntry(']]],
      [tests + 'SchedulerApplicationTests.java', [['    void statisticsUsesSeoulMonthAndKeepsUnknownDatesOutOfMonthlyCount(', '    private long reminderRows(']]],
      ['frontend/src/Statistics.tsx', []],
    ],
  },
  'reminder-retry': {
    brief: '일시적 발송 실패와 재시도를 변경·검토한다. 재시도 간격과 종료 한도, 같은 발송 키 유지, 동시 실행 중복 방지를 보존한다.',
    test: 'ReminderReliabilityTests,ResendMailTests',
    files: [
      [java + 'reminder/ReminderDelivery.java', null],
      [java + 'reminder/ReminderJobs.java', [['    Optional<Job> lock(', '    private record Existing('], ['    record Job(', '}']]],
      [java + 'reminder/ResendMail.java', [['    Result send(', '    enum Result ']]],
      [tests + 'reminder/ReminderReliabilityTests.java', [['    void twoWorkersCannotSendTheSameRowTwice(', '    private Map<String, String> reapply(']]],
      [tests + 'reminder/ResendMailTests.java', []],
    ],
  },
  'extraction-date': {
    brief: 'AI 추출 날짜의 근거 검증을 변경·검토한다. 원문과 일치하는 근거만 사용하고 기준일 없는 상대 날짜는 빈 값으로 유지한다.',
    test: 'DraftDatesTests,ExtractionContractTests',
    files: [
      [java + 'extraction/Draft.java', [['    private static Field validatedDate(', '    private static String nullableText(']]],
      [java + 'extraction/DraftDates.java', null],
      [java + 'extraction/OpenAiExtraction.java', []],
      [tests + 'extraction/ExtractionContractTests.java', [['    void screenshotIsEncodedAndRelativeDateStaysBlankWithoutReference(', '    void invalidRequestsDoNotCallProvider(']]],
      ['backend/src/test/resources/extraction/dates.tsv', null],
    ],
  },
};

const [name, ...args] = process.argv.slice(2);
if (name === '--list' && args.length === 0) {
  console.log(Object.keys(tasks).join('\n'));
  process.exit(0);
}
const full = args.includes('--full');
const refArg = args.find((arg) => arg.startsWith('--ref='));
const ref = refArg?.slice(6);
const task = Object.hasOwn(tasks, name ?? '') ? tasks[name] : null;
if (!task || (refArg && !ref) || args.length !== Number(full) + Number(Boolean(refArg))) {
  console.error('Usage: node scripts/task-context.mjs TASK [--full] [--ref=GIT_REF] | --list');
  process.exit(2);
}
const revision = ref ? execFileSync('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], {
  cwd: root, encoding: 'utf8',
}).trim() : null;

function read(path) {
  const content = revision ? execFileSync('git', ['show', revision + ':' + path], {
    cwd: root, encoding: 'utf8',
  }) : readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  return content.replace(/\r\n/g, '\n').trimEnd();
}

function excerpt(path, source, ranges) {
  if (ranges === null) return source;
  const lines = source.split('\n');
  return ranges.map(([start, end]) => {
    const first = lines.findIndex((line) => line.startsWith(start));
    const last = lines.findIndex((line, i) => i > first && line.startsWith(end));
    if (first < 0 || last <= first) throw new Error('Stale context anchors: ' + path + ' / ' + start);
    return `[lines ${first + 1}–${last}]\n` + lines.slice(first, last).join('\n').trimEnd();
  }).join('\n\n');
}

const parts = [
  `# ${name}\n${task.brief}\n`,
  '검증은 backend에서 mvnw.cmd 또는 ./mvnw로 ' + '-Dtest=' + task.test + ' test를 실행한다.',
  '작업에 필요한 구현·계약이 아래에 없으면 인덱스의 파일을 바로 열어 확인한다. 발췌를 전체 파일로 간주하지 않는다.',
  '## 지침\n' + read('AGENTS.md'),
  '## 소스 인덱스\n' + task.files.map(([path]) => '- ' + path).join('\n'),
];
for (const [path, ranges] of task.files) {
  if (!full && ranges?.length === 0) continue;
  const content = read(path);
  parts.push('## ' + path + '\n' + (full ? content : excerpt(path, content, ranges)));
}
console.log(parts.join('\n\n'));
