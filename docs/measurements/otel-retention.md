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

## 검증 출력의 로그 샘플링 분리

개발 환경·S. 2026-12-23 12:23 KST, 기준 커밋 `a838c07`. 원격 CI의 tail 검증에서 유지 대상 지연 트레이스 한 건을 로그로 확인하지 못했다. 같은 로컬 Collector에서 기존 tail 검증을 세 번 반복했을 때 각 회차는 통과했다. 원격 누락의 직접 원인은 확인되지 않았다.

별도 확인에서는 샘플러를 거치지 않은 같은 합성 span을 24회 보내 두 debug exporter에 전달했다. 내부 로거 경유 출력에는 10회, 직접 표준 출력에는 24회가 관찰됐다. 두 정책의 테스트 exporter를 직접 표준 출력으로 변경해 샘플링 정책의 결과를 Collector 내부 로그 샘플링과 분리했다. 이 변경은 두 시험 모드의 정책과 수용 조건을 그대로 사용한다. [Collector 0.136.0 debug exporter](https://raw.githubusercontent.com/open-telemetry/opentelemetry-collector/v0.136.0/exporter/debugexporter/README.md)

변경 후 위 두 명령을 재실행했다. 확률 정책은 같은 ID로 61개, tail 정책은 오류 36개·지연 36개를 보존했고 각 결과에서 두 span이 모두 확인됐다. 결정 시한 뒤의 오류 span은 기존과 같이 0/2였다. 로깅 비교를 재현하려면 프로세서가 없는 OTLP HTTP 파이프라인을 만들고 두 `debug` exporter를 연결한다. 두 exporter의 `verbosity`는 `detailed`, 한 쪽의 `use_internal_logger`는 `false`로 지정한다. 같은 본문으로 24회 요청을 보내고 `docker logs`의 표준 오류와 표준 출력에서 해당 trace ID를 센다.
