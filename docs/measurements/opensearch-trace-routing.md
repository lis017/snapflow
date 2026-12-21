# OpenSearch 알림 타임라인 조회 최적화

알림 문의에서 trace ID를 이미 아는 경우에도 일반 검색은 8개 샤드를 조회했다. 조회 필터나 인덱스 수를 바꾸지 않고, 새 알림 인덱스의 쓰기와 조회에 같은 trace ID 라우팅을 적용했다. 일반 검색에는 기존 경로가 적합하다. 단일 샤드 인덱스는 이 데이터에선 단순하지만 샤드별 처리량 확장 여지가 줄어든다. 개별 trace를 한 샤드에 모으면 특정 trace에 이벤트가 몰릴 때 편중될 수 있어서 이 경로는 ID가 명확한 운영 타임라인으로 한정했다. [OpenSearch 커스텀 라우팅](https://docs.opensearch.org/latest/search-plugins/searching-data/search-shard-routing/)

| 같은 인덱스·같은 쿼리 | 전체 샤드 | trace ID 라우팅 |
| --- | ---: | ---: |
| 요청당 탐색 샤드 | 8 | 1 |
| 1회차 HTTP p95 (ms) | 11.378 | 7.579 |
| 2회차 HTTP p95 (ms) | 14.466 | 5.714 |
| OpenSearch took p95 (ms), 1·2회차 | 7 / 7 | 2 / 1 |
| 기대 문서와 정렬 일치, 2회 합계 | 480/480 | 480/480 |

각 회차는 40개 ID를 6번씩 조회했다. 준비 조회 후 경로 순서를 번갈아 적용했고 클라이언트 HTTP 경과를 nearest-rank로 집계했다. 두 회차는 별도 컨테이너에서 실행했다. 구현 전 단독 기준선 HTTP p95는 24.160ms였으며, 속도 비교에는 동일 인덱스에서 번갈아 실행한 두 쌍만 사용했다. 128,000건 합성 로그의 샤드별 문서 수는 15,616~16,640건이었다. 한 trace가 폭증하는 워크로드, 동시 요청 처리량, 실제 운영 지연은 측정하지 않았다.

## 적용 범위와 실패 처리

- 쓰기 helper가 이벤트 키를 문서 ID로, trace ID를 라우팅 키로 사용한다. 정해진 필드만 색인하고 원본 로그와 개인정보는 전달하지 않는다. 상류 수집기는 같은 이벤트 재전송에 안정적인 순번을 사용해야 한다.
- 전용 인덱스는 라우팅 없는 쓰기를 거부한다. `_routing.required`는 값의 존재를 확인하므로 적재 경로를 이 helper로 통제해야 한다. 기존 인덱스에 조회 옵션만 켜면 다른 샤드의 이벤트를 놓칠 수 있다. 전환 시 새 인덱스에 재색인하고 라우팅 없는 기준 조회와 결과를 대조한다.
- 정확한 trace 필터는 같은 샤드의 다른 trace가 섞이는 것을 막는다. 비정상 샤드 응답·타임아웃·결과 상한 초과는 불완전한 타임라인 대신 실패로 드러낸다. 구간은 UTC 기준 시작 포함·종료 제외이며, 시각 동률은 이벤트 키로 정렬한다.
- 운영자 조회 CLI는 전용 색인에 대해서만 사용한다. 배포 환경에서 인가를 거치는 내부 주소가 필요하다. 이번에 Docker에서 쓴 보안 플러그인 비활성 구성은 루프백 실험용이다.

```sh
node scripts/benchmarks/opensearch-trace-routing.mjs smoke
node scripts/benchmarks/opensearch-trace-routing.mjs baseline
node scripts/benchmarks/opensearch-trace-routing.mjs paired

node ops-opensearch/trace-timeline.mjs snapflow-reminder-trace-v1-bench 00000000000000000000000000000001 2026-12-01T00:00:00.000Z 2026-12-01T00:00:04.000Z
```

CLI 예시는 `OPENSEARCH_URL`(기본 `http://127.0.0.1:9200`)에 예시 인덱스와 이벤트가 준비된 경우에 실행한다. 벤치마크는 동일 모듈로 인덱스 생성·Bulk 적재용 NDJSON·조회까지 실행하고 종료 시 실험 컨테이너를 정리한다. 부재 인덱스·라우팅 없는 쓰기·CLI는 실제 OpenSearch에 호출했고, 불완전한 성공 응답·타임아웃은 응답 대역으로 방어 분기를 검증했다. 최종 수용 기준은 두 회차 모두 9/9 통과했다. 서비스 배포에는 적용하지 않았다.

OpenSearch 2.19.4 · Docker 단일 노드 · 2 CPU · 1,400 MiB · JVM 512 MiB. [사전 조건](opensearch-trace-routing-plan.md) · [사전 기준선](evidence/opensearch-trace-baseline.jsonl) · [비교 1](evidence/opensearch-trace-paired-a.jsonl) · [비교 2](evidence/opensearch-trace-paired-b.jsonl)
