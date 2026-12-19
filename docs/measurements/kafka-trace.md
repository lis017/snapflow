# OpenTelemetry로 Kafka 수신 실패와 재시도 추적

[비교 계획](kafka-trace-plan.md) · [회차별 원본 로그](evidence/kafka-trace.jsonl)

| 조건 | W3C 헤더 | 발행 부모에 연결된 소비 span | 최종 MySQL 수신 | SDK span / OTLP 본문 |
| --- | ---: | ---: | ---: | ---: |
| 개선 전 · 추적 꺼짐 | 0/9 | 0 | 9/9 | 추적 미설치 |
| 개선 후 · 추적 꺼짐 | 0/9 | 0 | 9/9 | 0 / 0B |
| 개선 후 · 샘플링 100% | 9/9 | 12/12 | 9/9 | 21 / 34,185B |
| 개선 후 · 샘플링 0% | 9/9 (sampled 비트 0) | 0 | 9/9 | 0 / 0B |

3회 모두 정상 메시지 둘 사이에서 한 메시지의 수신 테이블을 일시적으로 막았다. 오류 소비 span과 성공 재시도는 같은 Kafka 발행 span을 부모로 가졌다. 앞뒤 두 정상 메시지의 trace ID와는 섞이지 않았다. 소비 실패가 의도된 세 이벤트 모두 다른 단계와 한 trace로 연결됐고 MySQL에는 회차당 세 건이 한 번씩만 반영됐다.

확장된 Spring Kafka listener factory는 Boot 구성기를 사용해 기존 재시도 처리와 오프셋 동작을 보존한다. producer와 consumer에만 필요한 관측을 적용하고, W3C traceparent는 Kafka 헤더로 전달한다. 사용자·메일·업무 이벤트 ID를 스팬에 추가하지 않으며 테스트에서 합성 ID의 스팬 속성·이벤트 노출을 검사한다. 기존 Outbox 저장 시점까지의 trace 지속과 RabbitMQ 계측은 이 실험 범위 밖이다.

100% 샘플링의 전송량은 스택이 붙은 장애 span을 포함한 OTLP HTTP 요청 본문 합계다. 0%에서는 Kafka의 컨텍스트 헤더가 남아도 수집된 span은 0이었다. 정상 전송 이후 시험 수집기가 HTTP 400을 한 번 반환했고, 그때의 별도 Kafka 이벤트도 MySQL에 정상 반영됐다. 외부 수집기 장애는 관측 유실 가능성을 남긴다. 운영자 조사 시간과 장기 수집 비용은 미측정이다.

Windows Docker Desktop, MySQL 8.4.13, Kafka 4.2.0, Spring Boot 3.5에서 합성 이벤트로 실행했다. 실제 Kafka와 MySQL, 시험용 OTLP HTTP 수신기를 사용했다. baseline은 로컬 `4a3c96f`·공개 대응 `c6830a4`, 샘플링 100%·0%는 공개 수정본 `9f7d2ee`에서 실행했다.

```sh
cd backend
sh ./mvnw -B --no-transfer-progress -Dtest=KafkaTracingIT -Dtrace.lab.mode=sampled test
sh ./mvnw -B --no-transfer-progress -Dtest=KafkaTracingIT -Dtrace.lab.mode=unsampled test
```

운영 설정은 `SNAPFLOW_TRACING_ENABLED`, `SNAPFLOW_TRACING_SAMPLE_PROBABILITY` 및 `SNAPFLOW_OTLP_TRACES_ENDPOINT`다. 기본값은 비활성화이며, 활성화하면 샘플링 기본값은 10%다. [GitHub Actions Verify](https://github.com/lis017/snapflow/actions/runs/50451750540) · [Spring Kafka Observation](https://docs.spring.io/spring-kafka/reference/kafka/micrometer.html) · [Spring Boot OTLP](https://docs.spring.io/spring-boot/3.5/reference/actuator/tracing.html)
