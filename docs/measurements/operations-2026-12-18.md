# SnapFlow 알림 운영 실험

실험에 사용한 작업 브랜치 기준 커밋은 `d8040ec`이다. 공개 저장소에서 이 실험을 재현할 기준은 `15bcbb4`이며, 두 기준의 백엔드와 기존 Kubernetes 워크로드 매니페스트가 동일함을 확인했다. 수용 조건은 [측정 계획](operations-2026-12-18-plan.md), 재현 명령은 [실행 안내](../../deploy/operations/README.md)에 있다. Windows Docker Desktop에서 MySQL 8.4.13, Kafka 4.2.0, RabbitMQ 4.2.4, Prometheus 2.51.2, Grafana 10.4.2, Helm 3.19.4를 사용했다.

## 결과

| 검증 | 대조군 | 결과 |
|---|---|---|
| 이벤트 복구 | DB 커밋 뒤 한 번 발행, 실패 후 재전송 없음 | 마무리 2회 모두 Kafka 0/1→1/1, RabbitMQ 0/1→1/1 |
| 수신 멱등성 | 동일 이벤트를 추가 발행 | 브로커별 해당 이벤트 수신 이력 1건 |
| 트랜잭션 | 이벤트 삽입 후 강제 롤백 | 잔존 이벤트 0건 |
| 브로커별 검증 | Kafka 새 그룹으로 읽기, RabbitMQ 오류 페이로드 발행 | 재발행된 Kafka 이벤트 2개 재생, RabbitMQ DLQ 이동 확인 |
| 운영 관측 | 합성 적체 1건 주입 | Prometheus 값을 Grafana 프록시에서 조회, 패널 5개. 앱 포트의 메트릭 요청 HTTP 401 |
| 진단 | 같은 운영 신호를 4개 쿼리로 순차 조회 | 합성 8건 같은 판정 8/8, 쿼리 32→8회. 실제 로컬 Prometheus에서도 동일 후보, 4→1회 |
| 릴리스 복구 | 같은 이미지 실패에 25초 제한, 원시 매니페스트 + `kubectl rollout undo` | 수동 롤백 1→0회. 기존 앱 20/20 응답 각각 확인, Helm 실패 리비전 2·복구 리비전 3·후속 스모크 통과 |

### 장애와 복구의 수치 해석

- 보호 대상은 공급자 발송 자체와 구분되는 운영 이벤트다. 브로커 I/O는 기존 알림 트랜잭션 밖에서 실행한다. Kafka는 컨테이너 프로세스를 일시 정지했고, RabbitMQ는 브로커 앱을 정지했다. 두 모드의 복구 지연을 서로 비교할 수 없다. 이번 환경은 각 브로커의 단일 노드에서 장애 유형 한 가지씩을 실험했다.
- RabbitMQ 프로세스 일시 정지 실험에서 발행 확인 전에 채널 RPC가 막힐 수 있음을 발견했다. TCP 연결 외에 채널 RPC·핸드셰이크 제한을 추가했다. 최종 검증에서 정지 상태의 발행 실패 반환은 3,012ms였다.
- Helm 종단은 원시 25,760ms, Helm 27,573ms였다. 원시 흐름의 운영자 판단 시간은 스크립트가 즉시 `undo`를 호출하므로 미측정이다. 이 실험의 이점은 복구 명령의 자동화다. Helm 롤백은 앱 워크로드를 대상으로 한다. V7의 추가 테이블은 이전 앱과 같은 DB에 남을 수 있다.
- AX의 대조군과 개선군은 같은 운영 신호를 읽고 같은 판단 규칙을 쓴다. 묶음 조회로 줄어든 값은 API 요청 수다. 모델은 관측된 허용 후보에서 다음 수동 점검을 골랐다. 실제 로컬 신호가 공급자 재시도와 릴레이 적체를 동시에 보일 때 미확정 판정이 유지됐다. 모델 정확도, 사람 조사시간, 개발시간·토큰 개선은 이번 비교에서 미측정이다.
- 검증 중 PromQL 이항 집합 연산의 기본 라벨 매칭에서 같은 대상의 다른 메트릭이 빠지는 것을 실제 스크랩으로 잡았다. 메트릭 이름 정규식 셀렉터로 바꾼 뒤 순차 조회와 일괄 조회의 결과를 재검증했다.
- 지원 직무 참고로 토스뱅크 플랫폼 서버 채용에서 Java, Kafka, Prometheus, Grafana 활용을 확인했다. 기술별 처리량 경쟁보다 장애 처리, 운영 판정과 복구 자동화에 실습 범위를 맞췄다. [채용 공고](https://toss.im/career/job-detail?job_id=4521687003)

### 공통 검증

Linux 컨테이너에서 Node 24·JDK 21로 공통 명령을 실행해 스크립트 테스트 10건, 백엔드 테스트 35건, 프런트 타입 검사·빌드를 통과했다. 브로커 통합 테스트 2건은 Docker Desktop에서 별도 실행했다. Windows의 Vite 네이티브 빌드 프로세스가 종료 코드 3221226505로 실패한 시도가 있어 최종 공통 검증은 Linux 환경에서 확인했다. 환경 차이를 개발시간 비교에 사용하지 않았다.

### 선별 원본 결과

```text
OPS mode=rabbit baseline_received=0 receipts_after_recovery=1 outbox_recovered=1 duplicate_receipt_rows=1 rollback_events=0 outage_ms=1771 recovery_ms=3278
OPS mode=kafka baseline_received=0 receipts_after_recovery=1 outbox_recovered=1 duplicate_receipt_rows=1 rollback_events=0 outage_ms=4118 recovery_ms=399

OPS rabbit_frozen_publish_failed_ms=3012
OPS mode=rabbit baseline_received=0 receipts_after_recovery=1 outbox_recovered=1 duplicate_receipt_rows=1 rollback_events=0 outage_ms=1692 recovery_ms=3532
OPS mode=kafka baseline_received=0 receipts_after_recovery=1 outbox_recovered=1 duplicate_receipt_rows=1 rollback_events=0 outage_ms=4122 recovery_ms=402
Tests run: 2, Failures: 0, Errors: 0, Skipped: 0

AX synthetic_cases=8 sequential_queries=32 batched_queries=8 decisions_agree=8
grafana_panels=5 grafana_pending=1 public_metrics_status=401
AX live: verdict=미확정, source=model, checkCode=RELAY_BACKLOG, pending=1, oldestSeconds=159

observationTimeout=25s
raw: elapsedMs=25760 successfulProbes=20 manualRollbackCommands=1
helm: elapsedMs=27573 successfulProbes=20 manualRollbackCommands=0 failedRevision=2 rollbackRevision=3 smoke=passed
```
