# OpenTelemetry 장애 추적의 tail 샘플링

같은 트레이스 ID를 상태에 무관하게 확률 필터링하면 뒤에 발생한 오류나 지연도 같이 버린다. 실제 OpenTelemetry Collector의 40% 확률 프로세서와 1초 동안 span을 모은 뒤 오류 또는 500ms 이상 지연을 보존하는 tail 정책을 비교했다.

| 실제 exporter의 결과 | 40% 확률 필터 | 오류·지연 보존 |
| --- | ---: | ---: |
| 오류 트레이스 | 13/36 | 36/36 |
| 긴 트레이스 | 12/36 | 36/36 |
| 정상 트레이스 | 36/108 | 0/108 |
| 전체 export | 61 | 72 |
| export된 trace의 두 span 완전성 | 61/61 | 72/72 |

OpenTelemetry Collector Contrib 0.136.0 단일 노드, Docker 1 CPU·512 MiB. 같은 ID와 상태의 60개 추적을 조건별 3회 재생했고 오류 상태는 루트 이후 140ms에 도착한 자식 span으로만 전달했다. Collector의 debug exporter에서 ID별 실제 span을 셌다. 개선안은 이 구성에서 정상 표본을 내보내지 않으므로 정상 기준선 분석에는 별도 정책이 필요하다. 총 export 수가 61→72로 늘어 수집량 절감도 주장하지 않는다.

결정 시한 이후에 오류 span을 보낸 한 추적은 0/2 span이 export됐다. 1초 결정 대기와 버퍼에 보관하는 추적 한도 256개는 예제 값이다. 실제 샤드 여러 대에서는 추적 ID를 기준으로 라우팅하고, 수집 지연과 부하에 맞춰 대기 시간을 결정해야 한다. 운영 샘플 유실률과 버퍼 메모리는 미측정이다.

```sh
node scripts/benchmarks/otel-retention/compare.mjs probabilistic
node scripts/benchmarks/otel-retention/compare.mjs tail
```

공개 기준선 `51182f7`. [실측 로그](evidence/otel-retention.jsonl) · [확률 샘플링 프로세서](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/processor/probabilisticsamplerprocessor) · [Tail 샘플링 프로세서](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/processor/tailsamplingprocessor)
