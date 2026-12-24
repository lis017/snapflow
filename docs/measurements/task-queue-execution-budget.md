# Codex 작업 큐 실행 예산 통제

개발 환경·M. 2026-12-24 11:09 KST 착수. 최초 비교 기준은 `85adc526`이다. AI 작업의 과소비를 실행 중 방지하고 중단 사유를 설명할 수 있는 경험이 필요하다는 직접 요청에서 시작했다. 실제 사용자 비용 사고나 절감액은 확인하지 않았다.

## 설계와 검증 범위

- 기존 `codex exec --json` 로거는 턴이 끝날 때 사용량을 전달한다. App Server의 `thread/tokenUsage/updated`를 구독하고, 남은 토큰을 소진하면 현재 턴에 `turn/interrupt`를 전송한다. 시간 제한도 같은 중단 경로를 쓰고, 종료 알림이 오지 않으면 전용 프로세스 트리를 종료한다. [Codex App Server 프로토콜](https://developers.openai.com/codex/app-server)
- 구현·검토를 합산한 작업자 토큰, 경과 시간, 재시도 한도를 큐가 관리한다. 구현과 독립 검토의 첫 호출을 기본 횟수로 보고 반복 호출은 공통 재시도 한도에 포함한다. 기계 검증에는 기존 `verificationSeconds`와 `verificationRuns`가 따로 적용된다.
- 실행 전 예산을 예약하고, 턴 ID와 보고된 토큰을 `queue-state.json`에 저장한다. 비정상 중단이나 최종 사용량 누락 시 기존 토큰 예약을 사용한 것으로 보수적으로 계산한다. 초과 후보는 커밋하지 않고 작업 트리에 남긴다.
- `report.json`이 승인 요청 ID를 공개한다. 로컬 운영자가 요청 ID와 새 누적 한도를 직접 제출할 때만 재개가 가능하다. 승인 중복 사용과 작업 예산 갱신 경쟁을 큐 잠금으로 막는다. 재개는 남은 코드 변경에서 새 턴으로 시작한다.
- 토큰은 보고된 스냅샷 기준이다. 이미 시작한 모델 응답은 한도를 통과할 수 있고, 시작 전 입력 토큰과 공급자 청구액은 이 인터페이스에서 상한을 보장할 수 없다. 중단이 이미 완료한 도구 부작용을 되돌리지는 않는다.

## 비교

| 확인 조건 | 기존 | 변경 후 |
| --- | --- | --- |
| 격리 Git 작업 1건, 토큰 한도 100, 보고 사용량 101 | 후보 커밋, `ready` | 후보 커밋 0건, `approval-needed` |
| 승인 전 재실행, 낡은 요청 또는 재시도 부족 | 해당 승인 경로 없음 | 작업자 추가 호출 0회, 잘못된 승인 거부 |
| 위 작업의 누적 한도를 200 토큰·45초·재시도 1회로 승인 | 해당 승인 경로 없음 | 이전 101을 차감한 99 토큰으로 한 번 재개, 누적 보고 108, 후보 완료 |
| 중단 명령에 응답하지 않는 별도 자식 프로세스 | 동일 조건 미측정 | Windows에서 중단 요청 전송 후 프로세스 종료 및 지연 파일 쓰기 없음 |

Windows, Node 24.22.3의 합성 작업을 사용했다. 실제 설치된 Codex CLI 0.180.0-alpha.5와 기존 ChatGPT 인증으로 읽기 전용 합성 프롬프트를 같은 조건에서 각 한 번 더 비교했다. 토큰 임계값 1에서는 처음 보고한 14,748 토큰을 관찰한 뒤 `interrupted`였고, 150,000에서는 14,749 토큰을 보고하고 `completed`였다. 청구 비용, 절감율, 운영 환경 사용량은 미측정이다.

```sh
node --test scripts/tests/task-queue-budget.test.mjs scripts/tests/task-queue-isolation.test.mjs
node scripts/benchmarks/task-queue.mjs
```

실제 CLI 확인은 격리된 빈 디렉터리에서 `runBudgetedTurn`에 `phase: 'review'`, `timeoutMs: 45000`, `prompt: 'Return only OK. Do not execute tools.'`를 주고, 각각 `remainingTokens: 1`, `remainingTokens: 150000`으로 실행했다.

사용자가 필요로 한 통제 항목은 토큰·시간·재시도·진행 저장·승인이다. Codex가 기존 큐의 초과 수용을 재현하고 App Server 취소 연동, 영속 승인과 재개, 전후 수용 검증을 수행했다.
