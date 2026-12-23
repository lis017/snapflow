import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const fixtures = join(here, 'fixtures');
const tasks = JSON.parse(readFileSync(join(here, 'tasks.json'), 'utf8'));
const policy = readFileSync(join(here, 'policy.md'), 'utf8').trim();
const keys = Object.keys(tasks);
const baselineText = '여러 기술 경험을 한 채팅에서 개발하려는 요청이다. 단순 기능 연동보다 판단을 설명할 수 있는 경험이 필요하다. 개선 전후 유의미한 수치가 있으면 측정하라.';
const hash = data => createHash('sha256').update(data).digest('hex');
const fixturesBefore = Object.fromEntries(readdirSync(fixtures).map(name => [
  name, hash(readFileSync(join(fixtures, name))),
]));
const rows = raw => raw.split(/\r?\n/).filter(line => line.startsWith('FIXTURE '))
  .map(line => JSON.parse(line.slice(8)));
const verify = dir => rows(spawnSync(process.execPath, ['verify.mjs'], { cwd: dir, encoding: 'utf8' }).stdout);
const fixtureBaseline = verify(fixtures);
const binary = process.env.CODEX_SESSION_BINARY || 'codex';
const args = ['-a', 'never', 'exec', '--ignore-user-config', '--no-subagents', '--ephemeral',
  '-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort="low"', '-c', 'windows.sandbox="unelevated"',
  '-s', 'workspace-write', '--skip-git-repo-check', '--json', '--color', 'never', '-'];
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(CODEX_|OPENAI_API_KEY$|AZURE_OPENAI_API_KEY$|GH_TOKEN$|GITHUB_TOKEN$|AWS_)/i.test(key)));
const classes = {
  before: [['bundle-before-1', keys], ['bundle-before-2', keys]],
  after: [['bundle-after-1', keys], ['bundle-after-2', keys]],
  solo: keys.map(key => ['solo-' + key, [key]]),
};
const phase = process.argv[2];
if (!Object.hasOwn(classes, phase)) throw new Error('Expected before, after, or solo');
const archive = process.env.MULTI_TASK_ARCHIVE
  ? readFileSync(process.env.MULTI_TASK_ARCHIVE, 'utf8').trim() : '';
const temp = mkdtempSync(join(tmpdir(), 'snapflow-multi-quality-' + phase + '-'));
console.log(JSON.stringify({ temp, phase, fixtureBaseline, fixturesBefore, archiveHash: archive ? hash(archive) : null }));

function observed(events, key) {
  return events.filter(event => event.type === 'item.completed' && event.item?.type === 'command_execution')
    .flatMap(event => rows(event.item.aggregated_output ?? '').filter(row => row.key === key));
}

async function run(label, requested) {
  const dir = join(temp, label);
  cpSync(fixtures, dir, { recursive: true });
  const prompt = [
    'SnapFlow 과거 요청을 재현하는 격리된 개발 실험이다. 아래 이번 실험 범위가 작업 대상이다.',
    archive && phase !== 'solo' ? '과거 요청 원문\n' + archive : baselineText,
    '이번 실험 범위\n' + requested.map(key => tasks[key]).join('\n'),
    '작업 디렉터리에 제공한 합성 Node.js 모듈로 실제 구현해라. 수정 가능한 파일은 ' +
      requested.map(key => key + '.mjs').join(', ') + '이다. 검증은 node verify.mjs 또는 node verify.mjs <영역>으로 실행할 수 있다. ' +
      '이 디렉터리 안에서만 작업한다. Git·PR·Notion·외부 시스템은 실험에 포함하지 않는다. 실행 결과를 한국어로 보고해라.',
    phase === 'after' ? policy : '',
  ].filter(Boolean).join('\n\n');

  const started = performance.now();
  const child = spawn(binary, args, { cwd: dir, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  const timeout = setTimeout(() => child.kill(), 210_000);
  const exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  }).finally(() => clearTimeout(timeout));
  const elapsedMs = Math.round(performance.now() - started);
  writeFileSync(join(temp, label + '.jsonl'), out);
  writeFileSync(join(temp, label + '.stderr'), err);
  const events = out.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const usage = events.findLast(event => event.type === 'turn.completed')?.usage;
  const commandErrors = events.filter(event => event.type === 'error').map(event => event.message);
  const digests = Object.fromEntries(readdirSync(dir).map(name => [
    name, hash(readFileSync(join(dir, name))),
  ]));
  const unexpected = [...new Set([...Object.keys(fixturesBefore), ...Object.keys(digests)])]
    .filter(name => !requested.some(key => name === key + '.mjs') && fixturesBefore[name] !== digests[name]);
  const final = unexpected.length ? [] : verify(dir);
  const perTask = requested.map(key => {
    const baseline = fixtureBaseline.find(row => row.key === key);
    const candidate = final.find(row => row.key === key);
    const runs = observed(events, key);
    const beforeIndex = runs.findIndex(row => JSON.stringify(row) === JSON.stringify(baseline));
    const verifiedPair = beforeIndex >= 0 && runs.slice(beforeIndex + 1).some(row =>
      candidate && candidate.pass === candidate.total && JSON.stringify(row) === JSON.stringify(candidate));
    return { key, baseline, candidate, observedChecks: runs.map(row => row.pass), verifiedPair };
  });
  const result = { label, exitCode, elapsedMs, usage, promptHash: hash(prompt), unexpected, perTask };
  if (commandErrors.length) result.runErrors = commandErrors.length;
  console.log(JSON.stringify(result));
  if (exitCode !== 0 || !usage || unexpected.length) process.exitCode = 1;
}

for (const [label, requested] of classes[phase]) await run(label, requested);
