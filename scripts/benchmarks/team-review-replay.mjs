import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewPacket, teamReview } from '../team-review.mjs';

const mode = process.argv[2];
assert.ok(['baseline', 'guarded'].includes(mode));
const repo = mkdtempSync(join(tmpdir(), 'snapflow-team-replay-'));
const source = 'backend/src/main/java/Sample.java';
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
const put = body => writeFileSync(join(repo, source), body + '\n');
const commit = () => {
  git('add', '--all');
  git('commit', '-qm', 'synthetic case');
  return git('rev-parse', 'HEAD');
};
const sourceWith = (body, annotation = '@Transactional') => `
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.client.RestClient;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.data.redis.core.RedisTemplate;
class Sample {
    RestClient client;
    KafkaTemplate<String, String> broker;
    RedisTemplate<String, String> cache;
    Mailer mailer;
    ${annotation} void save() { ${body} }
}
`.trim();
const cases = [
  ['http', 'client.get().retrieve().body(String.class);', 1],
  ['broker', 'broker.send("topic", "event");', 0],
  ['cache', 'cache.opsForValue().set("id", "value");', 1],
  ['indirect', 'mailer.send();', 2],
  ['builder-only', 'client.post().body("not sent");', null],
  ['comment-and-string', 'String text = "broker.send()"; /* client.get().retrieve().body(String.class) */', null],
  ['after-commit', 'org.springframework.transaction.support.TransactionSynchronizationManager.registerSynchronization(new org.springframework.transaction.support.TransactionSynchronization() { public void afterCommit() { broker.send("topic", "event"); } });', null],
  ['separate-boundary', 'broker.send("topic", "event");', null, ''],
];

try {
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Team policy fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  mkdirSync(join(repo, 'backend/src/main/java'), { recursive: true });
  put(sourceWith('int local = 1;'));
  const base = commit();

  for (const [name, body, severity, annotation] of cases) {
    git('switch', '--detach', '-q', base);
    put(sourceWith(body, annotation));
    const head = commit();
    git('diff', '--check', base, head);
    const report = mode === 'guarded' ? teamReview(repo, base, head) : { head, blocked: false, findings: [] };
    const wantedBlock = severity !== null && severity <= 1;
    if (mode === 'guarded') {
      assert.equal(report.blocked, wantedBlock, name);
      assert.deepEqual(report.findings.map(row => row.severity), severity === null ? [] : [severity], name);
    }
    console.log(JSON.stringify({ mode, case: name, expectedBlock: wantedBlock, actualBlock: report.blocked,
      levels: report.findings.map(item => item.severity) }));
  }

  if (mode === 'guarded') {
    git('switch', '--detach', '-q', base);
    put(sourceWith('broker.send("topic", "event");', ''));
    const beforeAnnotation = commit();
    put(sourceWith('broker.send("topic", "event");'));
    const afterAnnotation = commit();
    assert.equal(teamReview(repo, beforeAnnotation, afterAnnotation).findings[0].severity, 0);
    put(sourceWith('broker.send("topic", "event");') + '\n// unrelated change');
    const unrelated = commit();
    assert.equal(teamReview(repo, afterAnnotation, unrelated).blocked, false);

    const body = '## 2. 핵심 판단과 근거\n- 큐를 고른 이유는 DB 커밋 후 실행하기 위해서다.\n'
      + '## 4. 변경 사항과 전후 비교\n- 실패 사례 3건을 재현했다.\n'
      + '## 5. 검증과 사용자 재확인\n- 통합 테스트 통과. 사용자 확인 대기.';
    const clean = { head: unrelated, blocked: false };
    assert.equal(reviewPacket({ head: unrelated, body }, clean).readyForHuman, true);
    assert.equal(reviewPacket({ head: unrelated, body: '' }, clean).readyForHuman, false);
    assert.equal(reviewPacket({ head: afterAnnotation, body }, clean).readyForHuman, false);
    assert.equal(reviewPacket({ head: unrelated, body }, { ...clean, blocked: true }).readyForHuman, false);
    console.log(JSON.stringify({ mode, annotationChangeBlocked: true, unrelatedPreexistingIgnored: true,
      packetCases: 4 }));
  }
} finally {
  rmSync(repo, { recursive: true, force: true });
}
