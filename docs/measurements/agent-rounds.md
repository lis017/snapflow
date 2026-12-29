# 작업 발굴과 독립 판정 실행

저장소의 커밋된 HEAD에서 계획용 worktree를 만든다. 계획 에이전트가 저장소를 읽고 겹치지 않는 작업을 최대 세 개 제안한다. 각 작업은 새 하위 계획 세션에서 구현 순서와 정상·실패·경계 조건을 만든다. 작업 수와 수용 기준을 확정한 뒤 기존 작업 큐에 등록한다.

작업 큐는 작업별 브랜치와 worktree를 만들고 순서대로 실행한다. 작업 에이전트의 변경을 범위와 대조하고 후보 커밋을 만든다. 독립 판정 에이전트는 후보 커밋과 그 커밋에서 실행한 검사 결과에 근거해 수용, 재작업, 중지를 결정한다. 같은 후보에서 기계 검사와 수용 기준이 모두 통과해야 수용한다. 실패가 범위 안에서 고쳐질 때만 재작업하며, 중지나 예산 소진 시 작업을 보존한다. Node 테스트를 선택했을 때 실행된 통과 테스트가 없으면 검사 환경 오류로 처리한다.

## 실행

Git, Node 24, 계정에 로그인된 Codex CLI가 필요하다. 실행할 체크아웃의 HEAD가 기준 커밋이다. 저장소 밖에 요청 JSON과 기존 출력 디렉터리를 지정한다.

```json
{
  "id": "schedule-copy",
  "goal": "일정 목록의 빈 화면 안내와 관련 테스트를 개선한다.",
  "scope": ["frontend/src"],
  "repairs": 1
}
```

```powershell
node scripts/agent-rounds.mjs C:/work/rounds/request.json C:/work/rounds
```

`scope`는 계획 에이전트에 허용하는 저장소 상대 경로다. 수정 가능한 소스와 필요한 테스트 경로를 포함한다. 실제 작성 범위는 작업별 계획에서 더 좁아질 수 있다. 별도 후보로 검증할 수 없는 변경은 한 작업에 묶는다. `repairs`는 작업별 추가 구현 횟수로 기본 1회, 최대 2회다. 계획 호출은 세션당 최대 2분이며 작업 예산과 실행 큐의 스케줄링 한도는 코드에 있다. 로그인 계정의 Codex 사용량을 소비한다.

`rounds-<id>` 아래에 발견 근거, 작업 명세, 작업별 후보와 판정 이력이 남는다. 최종 출력에 `candidates-ready`가 있으면 등록된 작업들의 개별 후보를 검토할 수 있다. 원래 요청의 전체 충족 여부와 후보 간 통합은 기존 PR 및 통합 검증 절차에서 확인한다. `blocked` 또는 `no-tasks`면 출력과 해당 작업 디렉터리를 확인한다. 실행은 로컬 후보까지 진행한다. 같은 ID로 작업을 이어가려면 출력에 있는 큐를 기존 [작업 큐 실행기](../../scripts/run-task-queue.mjs)에 넘긴다. 계획 준비 중 중단됐다면 기록을 보존하고 새 ID로 재실행한다.

## 검증과 근거

```powershell
node --test scripts/tests/agent-rounds.test.mjs
node scripts/verify.mjs
```

합성 Git 저장소에서 실패 후 독립 재작업·수용, 판정 중지, 검사에 어긋난 수용 거부, 작업 범위 이탈, 횟수 소진을 재현한다. 현재 작업 구조는 동적 작업 분해와 평가 반복을 결합하고 실제 테스트에 후보 상태를 연결한다. [Anthropic의 에이전트 워크플로](https://www.anthropic.com/research/building-effective-agents), [OpenAI Symphony](https://openai.com/index/open-source-codex-orchestration-symphony/), [OpenAI의 제한된 Codex 수정 루프](https://developers.openai.com/cookbook/examples/codex/build_iterative_repair_loops_with_codex)
