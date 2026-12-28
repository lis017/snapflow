# 개인 개발 작업 명세와 무인 검수 큐

## 자연어 요청에서 바로 실행

첫 프로젝트 채팅은 자연어 요청을 독립 작업과 선행 관계로 정리한다. 종료 KEY의 계획에 목표와 요청 범위, 작업별 수용 기준, 전용 worktree·브랜치·기준 SHA, 승인 조건과 검증 명령을 적는다. 일반 요청은 새 구현 채팅 하나에 계획을 전달한다.

묶음은 조사 채팅이 종료 하네스에 대표 작업을 먼저 예약·인계한다. 대표 작업의 수용 검증을 확인하면 선행 조건을 충족한 작업마다 첫 구현 채팅을 예약·인계한다. 동시에 최대 두 채팅을 실행하고 채팅 ID와 수용 결과를 같은 KEY에 남긴다. 예를 들어 “알림 도움말과 통계 안내를 고치고, 검색 안내와 알림 도움말을 참조하는 릴리스 노트도 맞춰줘”라면 알림 도움말을 대표로 검증한다. 통계·검색 안내는 쓰기 범위와 자원이 겹치지 않으면 함께 시작할 수 있다. 릴리스 노트는 알림 도움말 후보를 포함하는 기준 SHA에서 시작한다.

각 구현 채팅은 실제 작업 경로와 승인 범위를 확인하고, 맡은 작업 안에서 독립 실행이 필요하면 아래 배치 명세를 작성해 기존 큐를 사용한다. 큐 작업은 전용 worktree에 배치하고 같은 기준에서 순서만 필요하면 `dependsOn`을 지정한다. 실행 전에 위임 권한과 작업별 모델·검증 예산을 확인하고, 별도 승인이 필요한 작업은 큐의 승인 대기로 둔다.

`node scripts/prepare-task-queue.mjs MANIFEST EXISTING_OUTPUT_PARENT --run`은 계획 검증, 별도 worktree 준비와 핀 고정 후 기존 큐 실행기를 시작한다. 기본값은 동시 작업 두 건과 큐 실행 한 시간이다. 작업별 모델·검증 예산은 계획에 둔다. `--run` 없이 호출하면 기존처럼 준비만 한다. 실행 결과는 준비 경로와 보고서에 남는다. 중단 후에는 출력의 동일 큐 경로를 `node scripts/run-task-queue.mjs QUEUE_DIR 2 3600`에 넘겨 이미 끝난 후보를 유지하면서 재개한다.

2026-12-28 14:32 KST 착수. 개발 환경 M. 기준 `3652bf2`에는 기존 준비·실행 명령과 모의 작업자 병렬 검증이 있었다. 이번 변경은 이를 프로젝트 채팅의 자동 진입 경로와 한 명령으로 연결했다. 실제 Git과 모의 작업자로 독립 두 건과 후속 한 건을 확인하고, 외부 승인 대기 작업을 하나의 명령으로 준비·실행해 승인 대기 상태와 작업자 호출 0건을 확인한다. 채팅 간 인계는 위 절차에 따른 운영 계약이다. 실제 모델 호출 비용과 작업 시간 절감은 미측정이다. 선행 완료와 독립 작업 실행 기준은 [GitHub Actions 워크플로 구문](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idneeds)을 참고했다.

## 여러 작업을 한 번에 준비하기

저장소에서 작업 목록 JSON을 하나 작성한다. 기존 `task.json` 예시에서 `worktree`와
`base`를 뺀 객체를 작업별로 `tasks`에 넣는다. 배치 최상위에는 고유한
`id`, 작업들이 공유하는 전체 40자리 기준 커밋 `base`, `tasks` 배열을 둔다.
예를 들어 `provider`와 `independent`의 `dependsOn`은 빈 배열로 두고,
`consumer`에는 `"dependsOn": ["provider"]`를 적는다. 같은 DB나 포트를 쓰는
작업에 동일한 `resources` 이름을 넣으면 동시에 실행되지 않는다.

```powershell
$queueHome = Join-Path $env:LOCALAPPDATA 'SnapFlowTaskQueues'
New-Item -ItemType Directory -Force -Path $queueHome | Out-Null
$batch = node scripts/prepare-task-queue.mjs C:/path/to/batch.json $queueHome | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw '작업 큐 준비 실패' }
node scripts/run-task-queue.mjs $batch.queue 3 3600
Get-Content -LiteralPath (Join-Path $batch.queue 'report.json') -Raw
```

준비 명령은 의존성 ID와 순환을 검사하고 `queue/<배치 ID>/<작업 ID>` 브랜치와
전용 worktree를 만든다. 모든 작업의 `pin`을 마친 뒤에만 `batch-<배치 ID>/queue`를
공개한다. 작업별 경로나 브랜치는 준비 결과에서 확인할 수 있다. 준비만으로 모델을
호출하지 않는다. 준비를 다시 할 때는 새 배치 ID를 사용하고, 이미 준비된 작업을
재개할 때는 같은 `run-task-queue.mjs` 명령을 실행한다. 큐는 완료된 후보를
다시 작업자에게 보내지 않는다.

`dependsOn`은 큐 실행 순서를 뜻한다. 선행 작업의 Git 변경을 후속 브랜치로
자동 전달하지 않는다. 코드 계약을 공유하는 경우 이미 반영된 공통 기준 SHA를
사용하거나, 선행 작업을 끝낸 뒤 해당 커밋을 기준으로 후속 배치를 준비한다.
준비 중 프로세스가 강제 종료되면 `.preparing`과 이미 생성한 worktree가 남을 수
있다. 그 경로를 실행기에 넘기지 말고, 상태를 확인한 뒤 새 배치 ID로 준비한다.

## 사용 흐름

1. 여러 개발 목표나 ChatGPT 대화를 그대로 전달한다. 요구사항과 수용 기준을 좋은 문장으로 다시 써서 넘길 필요는 없다. 작업을 받는 Codex가 원본의 결정·요구사항·금지 범위·미결정 사항을 구분하고, 요구사항별 ID와 수용 기준을 만든다. 구현 전에 문제 재현과 기준선을 남긴다.
2. 각 작업은 별도 Git worktree와 큐 밖 원본 기록을 사용한다. 큐 디렉터리는 모든 작업 worktree 바깥에 두고, 하위 폴더에 `task.json`을 만든다. 회사 자료, 원본 대화, 자격 증명은 공개 브랜치나 증거 파일에 올리지 않는다.
3. `pin`으로 깨끗한 기준 커밋, 작업 명세, 전역과 적용 범위의 저장소 `AGENTS.md`, 실행기 버전을 고정한다. 검증 단계는 기본값인 `auto` 또는 [명시한 등급](#위험도에-따른-검증)으로 선택한다.

```json
{
  "id": "reminder-status",
  "goal": "알림 상태 조회 개선",
  "worktree": "../snapflow-reminder-status",
  "base": "여기에 실제 40자리 기준 커밋",
  "level": "auto",
  "author": "queue-implementer",
  "requirements": [
    { "id": "status", "text": "조회된 상태와 실패 응답 규칙 유지" }
  ],
  "criteria": [
    { "id": "normal", "kind": "normal", "requirement": "status", "check": "backend", "expected": "저장한 상태를 반환" },
    { "id": "failure", "kind": "failure", "requirement": "status", "check": "backend", "expected": "지원하지 않는 상태를 거부" },
    { "id": "boundary", "kind": "boundary", "requirement": "status", "check": "backend", "expected": "조회 결과가 비어 있어도 정상 반환" }
  ],
  "scope": ["backend/src/main", "backend/src/test"],
  "dependsOn": [],
  "dependencies": [],
  "resources": ["reminder-db"],
  "budget": { "verificationSeconds": 240, "verificationRuns": 3, "workerSeconds": 1800, "tokens": 200000, "repairs": 1 }
}
```

worktree가 상대 경로면 명령을 실행하는 디렉터리 기준이다. 이동이나 Herdr 실행을 염두에 두면 절대 경로를 권장한다. `dependsOn`은 큐 실행 순서다. 코드 의존성이 있으면 준비한 worktree가 필요한 커밋을 포함하도록 하고, 해당 SHA는 `dependencies`에 적는다. 공통 파일의 동시 수정이나 동일 자원 사용은 한 큐에서 동시에 시작하지 않는다.

```sh
node scripts/task-completion.mjs pin /path/to/queue/reminder-status
node scripts/task-completion.mjs spec /path/to/queue/reminder-status
node scripts/run-task-queue.mjs /path/to/queue 3 28800
node scripts/task-completion.mjs batch /path/to/queue
```

자동 실행은 별도 Codex 작업자와 읽기 전용 검토자를 실행한다. 작업자는 허용 범위 안에서만 수정하고, 큐가 변경 경로를 확인해 커밋한다. 기계 검증과 독립 검토가 모두 통과한 후보만 완료로 집계한다. 실패하면 이전 판정을 전달해 제한 횟수 내에서 수정한다. 승인 대기와 실패가 다른 독립 작업을 막지 않는다. 단순 작업은 지정 검사만 수행한다.

Herdr 탭에서는 같은 명령을 실행한다. 기본 동시성 3, 최대 15다. 요청한 실행 시간까지 새 작업을 배정하며 이미 시작한 검증의 종료는 기다린다. 토큰은 세션 로거의 실제 사용량으로 집계하고 다음 모델 호출 전에 한도를 확인한다. 한 번의 응답 중 한도를 넘길 수 있으며 사용량을 읽지 못하면 다음 호출을 보류한다. 프로세스가 멈추면 같은 큐 명령을 다시 실행한다. 새 큐의 `run.lock`과 `queue-activity.sqlite`는 큐의 지속 상태 파일이다. 시작할 때 기존 감독 프로세스와 하위 작업의 SQLite 잠금을 확인한다. 이전 하위 작업이 끝나면 파일 삭제 없이 다시 실행할 수 있다. 이전 버전의 PID 텍스트 잠금을 가진 큐를 옮길 때는 기존 감독 프로세스와 하위 작업이 모두 종료됐음을 확인한 뒤 PID 파일을 별도로 보관한다.

큐에 두는 `report.json`에는 상태별 건수, 대기 의존성, 중단 사유, 보고된 토큰 합계와 사용량을 읽지 못한 호출 수가 남는다. 읽을 수 없거나 구조가 잘못된 작업 명세·실행 이력은 해당 폴더와 파일명을 표시하고 작업을 보류한다. 유효한 명세에 선언된 의존 작업은 준비 상태를 기다리고, 독립 작업은 계속 진행한다. 손상된 파일은 그대로 남으므로 복구한 뒤 같은 큐를 다시 실행할 수 있다. 작업자 프롬프트와 모델 응답은 큐 디렉터리에만 저장한다. Codex CLI가 PATH에 없으면 기존 CLI 실행 파일을 `CODEX_SESSION_BINARY`로 선택한다.

통합까지 실행하려면 네 번째 인수에 깨끗한 `integrate/*` worktree를 지정한다. 기존 `integrate-worktree.mjs`가 후보별 통합 검증을 실행하며 실패는 해당 병합을 중단한다. 승인 대기, 외부 쓰기, 배포, 추가 비용은 큐가 실행하지 않는다.

## 위험도에 따른 검증

`level`을 생략하거나 `auto`를 지정하면 먼저 등록한 작업 범위를 보고 최종 커밋의 Git diff로 다시 확인한다.

| 유효 등급 | 적용 대상 | 통과 조건 |
| --- | --- | --- |
| `quick` | README, 포트폴리오·측정 Markdown 또는 독립 Vue 활동 화면의 스타일을 일반 파일로 수정 | diff 검사와 명세에 지정한 검사. Vue 스타일은 빌드와 Chromium 키보드·검색·잘못된 입력 검증을 추가한다. |
| `feature` | 등록·알림·권한·공유 설정, 자동 분류 대상 밖의 파일, 추가·삭제·파일 모드 변경 | 정상·실패·경계 조건의 실행 가능한 테스트와 현재 커밋에 대한 별도 읽기 전용 검토 |
| `deep` | 동일 조건의 전후 측정을 명시한 작업 | 기능 검증과 기준·사후 측정 근거 일치 |
| `external` | 실제 운영·금전·파괴적 작업으로 표시한 변경 | 기존 승인 경로에서 대기 |

`quick`을 명시해도 낮은 위험의 변경만 간단 검증을 사용한다. 예를 들어 README와 알림 코드를 함께 바꾸면 기능 검증과 독립 검토가 적용된다. 등록한 범위에 위험이 섞이면 `pin`에서 정상·실패·경계 조건을 먼저 요구한다. 검증 중 파일 형식 변경 등으로 등급이 올라갔는데 수용 조건이 부족하면 후보를 보류한다. 큐 보고서의 `level`과 `reviewCalls`에서 적용 단계와 독립 검토 호출 수를 확인할 수 있다.

Vue 스타일 검증 전에는 `npm ci --prefix ops-vue`와 `npm ci --prefix frontend`로 해당 worktree에 의존성을 설치하고 `BROWSER_EXECUTABLE`에 Chrome 실행 파일을 지정한다. 이전 정책에 이미 고정한 큐는 같은 실행기로 마치거나, 새 정책을 적용할 작업을 깨끗한 기준에서 새로 고정한다.

```sh
node --test scripts/tests/risk-verification.test.mjs
```

## 근거와 승인 범위

- `deep`의 `baseline`에는 기준 커밋에 있는 JSON 근거를 `evidence`로 지정한다. 해당 JSON에 `metric`, `environment`, `runs`, `values`가 일치해야 한다. 검토자는 후보 커밋의 같은 형식 사후 근거를 반환한다. 게이트는 파일 일치와 조건 비교를 확인한다. 실험 데이터의 대표성과 측정 방법은 독립 검토에서 판단한다.
- 이름 문자열만으로 검토자 신원을 증명하지 않는다. 큐의 정상 경로는 검토를 새 프로세스의 읽기 전용 세션으로 분리한다. 게이트의 영수증과 큐 폴더는 작업자 편집 범위 밖에서 보관한다.
- 이 절차는 Git 저장소와 기존 검증 명령을 재사용한다. 원격 서비스에 작업 큐를 동기화하거나, 운영 권한을 받거나, Notion을 병렬로 쓰지 않는다. 기존 두 Notion 마스터를 쓰기로 승인한 뒤에도 최종 검토를 마친 단일 담당자가 순서대로 반영한다.
- 사용자 수정 지시가 반복되면 작업 자료에서 놓친 조건과 원인을 구분해, 재현 가능한 기준이나 좁은 정책 변경을 제안한다. 전역 지침 변경은 사용자가 승인한 뒤 적용한다.

## 실측

- 개발 환경·M. 기준 커밋은 `28d2a1f`다. 멀티 저장소와 실제 장시간 실행 전에, 같은 Windows/Node 24 환경의 새 Git worktree에서 정상·누락·위험 시나리오를 고정했다.
- 합성 후보 15건에서 기존의 실제 Git 변경 검사만 완료 판정으로 사용한 대조군은 준비되지 않은 12건을 완료로 표시했다. 새 완료 검사는 잘못된 완료 판정 0건, 기대 결과 일치 15/15였다. 이 대조군은 기존 SnapFlow의 등록 전용 브라우저 검수 전체를 뜻하지 않는다.
- Herdr Core에서 6건을 재현했다. 동시 실행 상한 3, 공유 자원 중복 실행 없음, 승인 대기와 그 후속 작업은 실행되지 않았다. 중단 후 재시작에서 깨진 작업만 복구했고, 준비된 후보 4개의 전용 브랜치 통합 검증을 확인했다. `main` 체크아웃 등록 거부와 검토 도중 후보 교체 차단을 별도 검사했다.
- 설치된 Codex CLI를 실제 실행한 합성 작업 2건에서는 8만 토큰 예산에서 한 작업이 독립 검토 전 멈췄다. 새 30만 토큰 조건에서 문서 수정과 입력 검증 기능이 모두 완료됐다. 구현·독립 검토 총 3회, 합계 233,769 토큰, 큐 경과 81.866초였다. CLI 세션 사용량에는 캐시 입력이 포함된다.
- 실제 사람 검수 시간, 운영 개발 생산성 개선율, 10~15개 동시 실행의 성능, 4~8시간 연속 운용, 새 정책이 활성화된 상태의 새 대화는 검증하지 않았다. Notion 반영은 승인 이후 단일 담당자가 처리하는 단계다.

```sh
node scripts/benchmarks/task-completion.mjs baseline
node scripts/benchmarks/task-completion.mjs guarded
node scripts/benchmarks/task-queue.mjs
# 기존 Codex 구독 사용량을 소비하는 선택 실험
node scripts/benchmarks/task-queue-live.mjs 300000
```

[비교와 큐 실측 로그](evidence/personal-task-gate.jsonl)

## 작업 파일 손상 격리

- 결함 수정·S, 2026-12-23 09:00 KST 착수. 공개 기준 커밋은 `0e16647`이다. 큐의 작업 명세 및 실행 이력 읽기, 결과 보고, 회귀 검증을 변경했다.
- Windows·Node 24.22.3·Git 2.43.0에서 선행 작업, 후속 작업, 독립 작업이 든 합성 큐로 세 조건을 전후 각각 1회 비교했다. 손상 조건은 잘린 명세 JSON, 잘린 실행 이력 JSON, 호출 목록이 잘못된 실행 이력이다.
- 이전에는 3건 모두 예외로 끝나 결과 보고서가 없었다. 수정 후에는 3건 모두 손상된 작업을 보류하고 원본을 보존했다. 후속 작업이 대기하는 동안 독립 작업을 완료했다. 입력 복구 후에는 두 작업만 실행해 모두 완료했다. 실행 이력을 빈 상태로 초기화하는 방식은 기존 호출 수와 예산 정보를 잃을 수 있어, 원본을 보존하고 해당 작업을 보류했다.
- `node --test scripts/tests/task-queue-isolation.test.mjs`로 재현한다. 기존 통합 재생 `node scripts/benchmarks/task-queue.mjs`에서도 작업 6건과 후보 통합 4건을 확인했다. 합성 작업자를 사용했으며 실제 모델 비용과 운영 장애 빈도는 미측정이다.

## 강제 종료 후 재실행

- 결함 수정·M. 2026-12-24 11:02 KST 착수. 기준 커밋 `85adc52`의 큐는 감독 프로세스가 종료된 뒤에도 잠금 파일이 있으면 `EEXIST`로 재실행에 실패했다. 재현 조건은 Windows, Node 24.22.3, 별도 큐 디렉터리다.
- 감독 프로세스에는 SQLite 배타 잠금을 사용하고, 모델 실행 로거·수용 검증·통합 검증은 현재 실행에 속하는 동안 읽기 잠금을 유지한다. 새 실행은 이전 하위 작업이 종료되어야 시작하며, 늦게 시작한 이전 호출은 기록된 실행 ID를 검사해 거부한다. 로컬 디스크의 한 큐 디렉터리를 재사용한다.
- 작업자가 반환한 뒤에는 후보 HEAD와 결과를 먼저 기록한다. 구현 결과를 Git에 적용하는 도중 끊겼다면 부모 커밋과 트리를 확인한다. 리뷰 결과는 검증 영수증의 바인딩이 같을 때만 기록한다. 커밋 후에도 현재 후보에 대한 기계 검증과 필요한 리뷰가 갖춰져야 `ready`가 된다.
- 이미 승인된 시간과 재시도 예산을 사용한다. 재시작 시 중단 시각을 정확히 알 수 없어 호출 예약 시각부터 다시 시작한 시각까지를 예약 한도 안에서 청구한다. 타임스탬프가 없는 기존 기록은 남은 예약 전체를 차감한다. 같은 큐를 재실행하며 Codex 데스크톱 앱 자동 재시작과 모델 대화 내역 재전송은 검증 범위에서 제외했다.
- 재현은 `node --test scripts/tests/task-queue-isolation.test.mjs`로 실행한다. 모델 호출은 합성 작업자로 대체하고 감독과 하위 프로세스는 실제로 강제 종료한다. 모델 사용 비용, 장시간 실운영 빈도, 사용자 재확인은 미측정이다.
