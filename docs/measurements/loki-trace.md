# Loki 알림 운영 로그 상관 조회

trace ID를 Loki 인덱스 라벨로 둘 경우 하나의 추적이 여러 컴포넌트를 지날 때마다 새 스트림이 생긴다. 단일 노드에서 인덱스 라벨을 컴포넌트로 제한하고 trace ID는 구조화 메타데이터로 옮겼다.

| 같은 알림 여정 | trace ID 인덱스 | 구조화 메타데이터 |
| --- | ---: | ---: |
| 일반 조건의 라운드별 인덱스 스트림 | 240 | 2 |
| 일반 조건에서 수용 로그 | 480/480 × 3 | 480/480 × 3 |
| 표본 상관 조회의 단계·서비스·순서 일치 | 36/36 | 36/36 |
| 스트림 한도 100에서 HTTP 응답 | 429 | 204 |
| 스트림 한도 100에서 실제 수용 로그 | 200/480 | 480/480 |
| 제한 조건에서 완전하게 조회한 추적 | 5/12 | 12/12 |
| 정상 조건의 추적 조회 p95 중앙값 | 39.56ms | 39.71ms |

일반 조건 3회와 제한 조건 1회는 서로 다른 Loki 인스턴스로 분리했다. 각 라운드에 합성 추적 120개, 추적당 4단계를 같은 순서와 상대 시각으로 밀어 넣었다. 조회는 10번째 추적마다 실행해 API 응답의 단계·서비스·시각 순서를 검증했다. 429는 요청 전체가 사라졌다는 뜻이 아니므로 결과 건수를 Loki에 다시 질의했다. 조회 지연 개선이나 장기 저장비는 주장하지 않는다.

서비스의 relay와 Kafka consumer는 동일한 내부 Outbox 이벤트 ID를 전달·재처리 로그 키로 사용한다. OpenTelemetry의 ID나 고객 식별자가 아니다. 기본 로깅은 꺼져 있고, `SNAPFLOW_REMINDER_TRACE_LOG_LEVEL=INFO`와 `LOGGING_FILE_NAME`으로 켤 수 있다. Alloy는 `SNAPFLOW_LOG_PATH`에서 로그를 읽고 `SNAPFLOW_LOKI_PUSH_URL`로 보낸다. 좁은 체크포인트 계약에 맞는 줄의 이벤트만 남겨 원본 로그 본문과 파일 경로 라벨을 버린다. 구성은 실제 Alloy→Loki에서 별도 재현한다. 로컬 실습의 Loki는 인증 없이 루프백에만 노출한다.

```sh
node scripts/benchmarks/loki-trace/compare.mjs indexed
node scripts/benchmarks/loki-trace/compare.mjs metadata
node scripts/benchmarks/loki-trace/compare.mjs collector
```

기준선 공개 커밋 `9b0655e`. Loki 3.5.8, Alloy 1.8.3, 로컬 Docker의 Loki 1 CPU·512 MiB 설정. 실측은 [JSONL](evidence/loki-trace.jsonl)에 있다. [Loki 카디널리티](https://grafana.com/docs/loki/latest/get-started/labels/cardinality/) · [구조화 메타데이터](https://grafana.com/docs/loki/latest/get-started/labels/structured-metadata/)
