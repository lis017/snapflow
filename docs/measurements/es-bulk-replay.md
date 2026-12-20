# Elasticsearch 백필의 부분 실패 재시도

한 페이지에서 일부 이벤트가 일시적으로 거절되면 전체 페이지를 건별로 재생하는 기준안이 이미 저장한 항목과 영구 거부 항목을 다시 보냈다. 후보는 최대 40개·16KiB bulk 단위로 보낸 뒤 응답의 작업 ID와 항목 상태를 확인하고 일시 실패 항목만 반복한다.

| 240개씩 같은 데이터, 조건별 3회 | 건별 호출과 페이지 재시도 | bulk와 항목 재시도 |
| --- | ---: | ---: |
| 회차별 HTTP 쓰기 요청 | 480 | 12 |
| 회차별 재전송한 ID | 240 | 6 |
| 회차별 정확히 확인한 문서 / 매핑 오류 격리 | 237 / 3 | 237 / 3 |
| 클라이언트 경과 중앙값 | 2,474.78ms | 321.08ms |

Elastic 8.19.0 단일 노드와 로컬 프록시가 같은 Docker 내부 네트워크에서 실행됐다. 프록시는 첫 시도의 여섯 작업에서 429만 주입하고 나머지는 실제 ES로 보낸다. 영구 거부 3건은 실제 매핑 오류다. 요청 수는 프록시가 받은 색인 쓰기 요청이며 클라이언트 시간에는 테스트의 재시도 대기가 포함된다. 운영 인덱싱 처리량은 미측정이다.

CREATE 409는 기존 원문이 같은 경우에만 재전송 성공으로 인정했다. 지속 429는 세 번 뒤 미해결로 남았고, 항목 결과 구조가 모호하거나 같은 ID의 원문이 다르면 체크포인트를 진행할 상태로 반환하지 않았다. 매핑 오류의 격리 저장은 호출자가 제공하는 콜백이 성공해야 완료된다. 이 모듈은 재처리 실험 도구이며 기본 Kafka 실서비스 경로를 교체하지 않는다.

```sh
node scripts/benchmarks/es-replay/compare.mjs baseline
node scripts/benchmarks/es-replay/compare.mjs bulk
```

공개 기준선 `477a30b`. [대조군 계획](es-bulk-replay-plan.md) · [실측 로그](evidence/es-bulk-replay.jsonl) · [Elasticsearch Bulk API](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/docs-bulk.html)
