# Actuator·Micrometer로 알림 발송 대기 분석

[사전 비교 계획](reminder-worker-plan.md) · [회차별 실측](evidence/reminder-worker.jsonl)

| 구성 | 배치 종료 중앙값 | 배치 시작→발송기 응답 p95의 중앙값 | 발송기 호출 경과 합 중앙값 |
| --- | ---: | ---: | ---: |
| 개선 전 직렬 · 비웹 기준 | 1827ms | 1745ms | 1699ms |
| 공개 개선 코드 · 작업자 1 | 1820ms | 1739ms | 1692ms |
| 공개 개선 코드 · 작업자 4 | 460ms | 450ms | 1660ms |

개선 코드의 동일 설정 비교에서 작업자 1→4로 배치 중앙값 **1820→460ms (74.7% 감소)**, 응답 시점 p95 중앙값 **1739→450ms (74.1% 감소)**였다. 순차 기준에서는 배치 시간 대부분이 발송기 호출이었다. 병렬 구간의 개별 발송기 경과 합은 서로 겹치는 시간을 합산한다.

Spring의 트랜잭션 프록시를 각 작업자가 직접 호출한다. 공개 코드의 기존 행 잠금과 발송 멱등 키를 그대로 사용하며, 한 poll에서 최대 20개를 읽고 1~4개 작업자를 사용한다. 다음 poll은 이전 배치가 끝난 뒤 시작한다. 예상 밖 작업자 예외에서 나머지 19건의 처리, 실패 행의 무변경, 다음 sweep의 복구를 확인했다. 기본 설정은 1개이며 `REMINDER_DELIVERY_WORKERS=4`로 켤 수 있다. 작업자 상한은 인스턴스별이다.

각 회차의 MySQL 상태는 발송 17건·60초 후 재시도 2건·영구 거절 1건이었다. 직렬 60건과 병렬 60건에서 추가 발송은 0건이었다. `operations` 프로필의 실제 `/actuator/prometheus`와 운영 포트 응답 200, 일반 포트 응답 401을 검증했다. 관측 이름은 `snapflow_reminder_sweep_seconds`, `snapflow_reminder_due_query_seconds`, `snapflow_reminder_provider_seconds`이며 발송기 시계열은 유한한 결과 라벨만 쓴다.

Windows Docker Desktop과 MySQL 8.4.13에서 공개 개선 커밋 `4741474`의 동일 테스트를 각각 한 번 예열하고 3회 계측했다. 최초 기준은 개선 전 로컬 커밋 `25a8d52`에서 먼저 실행했다. 지표의 p95는 회차당 20개 응답 시점의 nearest rank다. 측정에는 실제 MySQL과 합성 발송기를 사용했다. 사용자 HTTP 지연, 실제 발송 사업자의 한도와 대규모 배포의 지연은 측정 범위에 포함하지 않았다.

```sh
cd backend
sh ./mvnw -B --no-transfer-progress -Dtest=ReminderWorkerIT -Dreminder.lab.workers=1 -Dreminder.lab.http=true test
sh ./mvnw -B --no-transfer-progress -Dtest=ReminderWorkerIT -Dreminder.lab.workers=4 -Dreminder.lab.http=true test
```

```promql
histogram_quantile(0.95, sum by (le) (rate(snapflow_reminder_sweep_seconds_bucket[5m])))
histogram_quantile(0.95, sum by (le, outcome) (rate(snapflow_reminder_provider_seconds_bucket[5m])))
```

[GitHub Actions Verify](https://github.com/lis017/snapflow/actions/runs/50451137118) · [Spring Boot Actuator 메트릭](https://docs.spring.io/spring-boot/3.5/reference/actuator/metrics.html)
