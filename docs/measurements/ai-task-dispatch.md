# Codex 작업 분할과 병렬 배정

SnapFlow 프로젝트 채팅에서 독립 개발 결과가 둘 이상인 자연어 요청을 받으면, 담당 Codex가 결과별 쓰기 범위와 수용 기준을 정한다. 예를 들어 알림 안내와 통계 안내를 수정하고 알림 안내를 참조하는 릴리스 노트도 바꾸는 요청이라면, 두 안내를 함께 시작하고 알림 안내 검증이 끝난 뒤 릴리스 노트를 배정한다.

## 담당 Codex의 절차

1. 원문 요구를 작업별로 대조하고 완료 하네스 계획에 먼저 등록한다. 공통 계약이나 실행 자원이 겹치면 순서를 지정한다.
2. 저장소 밖에 JSON 계획을 작성한다. `run`은 고유 완료 키에 연결하고, `base`에는 통합 기준 커밋의 전체 SHA를, `limit`에는 동시 실행 수 1~3을 넣는다. `writes`는 저장소 기준 파일 또는 디렉터리 경로, `requires`는 선행 작업 ID 배열이다.
3. `node scripts/dispatch-tasks.mjs check <plan.json>`으로 계획을 확인하고 `node scripts/dispatch-tasks.mjs assign <plan.json>`으로 worktree를 만든다. `assigned` 항목을 같은 차례에 별도 하위 에이전트로 시작한다. 작업자에게 출력의 `worktree`, `start`, `goal`, `writes`, `acceptance`를 전달하고, 결과로 검증 근거와 후보 SHA를 받는다.
4. `active`는 이미 준비한 worktree다. 재개할 때 작업자 상태를 대조하고 기존 배정을 이어간다. 실행 도구를 쓸 수 없으면 담당자가 준비된 worktree에서 순차 실행한 범위를 기록한다.
5. 담당자가 후보와 수용 검증을 대조한 뒤 작업에 `result`를 기록하고 `assign`을 다시 실행한다. 성공은 `{"status":"passed","commit":"<전체 SHA>","evidence":"<검증 결과>"}`다. 실패는 `{"status":"failed","reason":"<첫 실패 원인>"}`이다. 실패 작업은 후속 조건을 해결한 뒤 여유 슬롯을 확인하고 같은 worktree에서 재개한다.
6. 모든 선행 SHA가 포함된 후보가 없으면 후속은 `needs-integration`이다. 담당자가 [기존 통합 검증](herdr-worktree-integration.md)을 적용하고 후속 항목의 `start`에 통합 SHA를 넣는다. 배정 시 기준 SHA를 고정한다. 앞선 후보가 바뀌면 기존 후속 worktree의 결과를 다시 쓰지 않고, 작업자를 정리한 뒤 새 실행에서 필요한 후보를 검증한다. 최종 후보의 통합·검수·PR은 담당자가 진행한다.

```json
{ "run": "example-request", "base": "<전체 Git SHA>", "limit": 2, "tasks": [
  { "id": "reminder-help", "goal": "알림 안내 변경", "writes": ["docs/reminders.md"], "requires": [], "acceptance": "현재 발송 조건이 표시된다" },
  { "id": "stats-help", "goal": "통계 안내 변경", "writes": ["docs/stats.md"], "requires": [], "acceptance": "집계 대상이 표시된다" },
  { "id": "release", "goal": "릴리스 노트 반영", "writes": ["docs/release.md"], "requires": ["reminder-help"], "acceptance": "검증한 알림 안내를 반영한다" }
] }
```

## 검증과 측정

개발 환경 M. 2026-12-28 14:32 KST 착수. 기준 커밋 `3652bf2`의 Herdr 절차에서는 담당자가 작업을 분리하고 배정했다. 이 작업의 선행 성공 조건은 GitHub Actions의 의존 작업 규칙을 참고했다. [GitHub Actions 워크플로 구문](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idneeds)

`node scripts/verify-task-dispatch.mjs`는 임시 Git 저장소에서 잘못된 경로·겹치는 쓰기·없는 선행·순환을 변경 전에 거부하고, 독립 2건의 배정·기준 SHA·재조회와 후속 대기를 확인한다. 실패의 전파 범위, 무관 작업 배정, 복구, 후보 범위 및 다중 선행 통합도 확인한다. 실제 모델의 분할 정확도, 시간 절감과 사용 비용은 미측정이다.
