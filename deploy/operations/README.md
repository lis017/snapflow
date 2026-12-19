# SnapFlow 알림 운영 검증

## 알림 결과 이벤트

`REMINDER_EVENTS_MODE`는 기본 `off`이며 `kafka` 또는 `rabbit`을 하나만 선택한다. 이메일 결과와 이벤트를 같은 MySQL 트랜잭션에 저장하고, 릴레이는 브로커 확인을 받은 행만 발행 처리한다. 확인 직후 릴레이가 종료되면 동일 이벤트를 다시 전송할 수 있다. 수신 이력의 PK로 중복을 제거한다. 이메일 수신자·본문·캠페인 이름을 이벤트에 싣지 않는다.

- Kafka는 관리되는 브로커 주소를 `SPRING_KAFKA_BOOTSTRAP_SERVERS`로 설정한다. 별도 그룹으로 보관 기간 안의 원본 스트림을 재생할 수 있다. 단일 파티션·복제 1은 로컬 실습 설정이다. 컨슈머의 DB 오류는 오프셋을 유지한 채 재시도한다. 스키마가 맞지 않는 레코드도 현재는 파티션 진행을 막을 수 있다.
- RabbitMQ는 `SPRING_RABBITMQ_ADDRESSES`로 연결한다. 발행 확인과 unroutable 반환을 검사한다. 일시 DB 실패는 별도 quorum 재시도 큐에 confirmed 발행한 뒤 원본을 ACK한다. 큐의 1초 TTL 뒤 원래 큐로 돌아오며 최대 두 번 재시도한다. 형식 오류·영구 실패·재시도 소진은 confirmed 발행으로 DLQ에 보낸다. [재시도 격리 실험](../../docs/measurements/rabbit-retry-isolation.md)
- 이벤트 릴레이는 이메일 스케줄러와 독립적으로 실행된다. 실험의 브로커 선택은 서비스 운영 중 병행 전송이나 브로커 간 마이그레이션 절차를 포함하지 않는다. 발행된 outbox와 수신 이력의 보존 정책은 트래픽·감사 요건에 맞춰 별도로 정해야 한다.

```sh
cd backend
./mvnw -B --no-transfer-progress -Dtest=ReminderBrokerIT test
```

## 관측과 진단

로컬 격리 스택에 임시 `OPS_DB_PASSWORD`와 `OPS_GRAFANA_PASSWORD`를 환경변수로 준비한다. RabbitMQ/Kafka는 위 테스트에서 자동으로 준비한다. 관측 스택은 기본 상태에서 브로커 없이 시작할 수 있고, 합성 outbox 데이터를 넣어 진단 실습을 재현할 수 있다.

```sh
docker compose -p snapflow-ops-metrics -f deploy/operations/compose.yaml up -d --build
node scripts/diagnose-reminders.mjs
node scripts/diagnose-reminders.mjs sequential
node --test scripts/tests/diagnose-reminders.test.mjs
docker compose -p snapflow-ops-metrics -f deploy/operations/compose.yaml down -v
```

Grafana는 `http://127.0.0.1:13000`, Prometheus는 `http://127.0.0.1:19090`에서 접근한다. 메트릭은 앱 포트와 분리된 9091에서만 노출된다. Compose는 9091을 호스트에 게시하지 않는다. 한 건의 합성 지연 또는 공급자 재시도 신호는 DB 컨테이너의 `reminder_outbox`에 현재 시각 기준으로 삽입할 수 있다. `--ai`는 로그인한 로컬 Codex CLI를 사용한다. 외부로 전달하는 값은 후보 코드와 집계 수치다. 모델은 기존 후보의 다음 점검만 선택하고, 명령 실행이나 결과 확정은 하지 않는다. 실행 파일을 직접 지정하려면 `SNAPFLOW_CODEX_EXECUTABLE`을 사용한다.

## Helm 롤백

차트는 기존 MySQL과 같은 네임스페이스 또는 다른 네임스페이스의 DB 주소 및 해당 애플리케이션 네임스페이스의 기존 Secret을 사용한다. 기존 EKS DDL 가드 파이프라인과 별개로 로컬 kind에서 검증한다.

1. 격리 kind의 `raw`에 `deploy/kubernetes/workloads.yaml`을 적용한다. 차트 비교용 `chart`를 만들고 두 네임스페이스에 같은 시험용 DB Secret을 둔다.
2. 같은 앱 이미지를 kind에 적재하고 raw의 앱 이미지를 그 태그로 설정한다. raw 릴리스 ID는 `local-initial`을 사용한다.
3. `pwsh -File scripts/compare-helm-rollback.ps1 -Kubeconfig <kind-kubeconfig>`를 실행한다. 스크립트가 잘못된 이미지를 주입한다. 격리된 클러스터에서만 실행한다.
4. `kind delete cluster --name <lab-name>`으로 클러스터를 종료한다.

실측과 한계는 [실험 기록](../../docs/measurements/operations-2026-12-18.md)에 있다.
