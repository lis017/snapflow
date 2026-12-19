# OpenSearch 버전 역전 방지와 alias 교체

제목을 keyword에서 text로 바꾸는 동안 이전 인덱스의 스냅샷을 읽은 뒤 최신 상태와 삭제가 들어오면, 지연된 복사 작업이 최신 문서를 덮을 수 있다. 브로커나 원천 원장이 주는 버전을 OpenSearch external version으로 쓰고, 롤백 기간에 이전·신규 인덱스에 같은 변경을 반영한다. 삭제는 검색 alias가 필터링하는 tombstone으로 유지한다.

| 같은 순서 역전 시나리오 3회 | 무조건 쓰기·전환 | 버전·전환 검증 |
| --- | ---: | ---: |
| 조회 결과에 남은 이전 상태 | 54건 | 0건 |
| 삭제 뒤 재노출 | 24건 | 0건 |
| 대상 누락 또는 버전 불일치 상태로 alias 전환 | 3/3 | 0/3 |
| 누락 후보의 전환 차단 | 0/3 | 3/3 |

각 회차에 초기 48건을 읽은 뒤 상태 수정 18건, 삭제 8건, 신규 4건을 먼저 적용하고 스냅샷을 후행 재생했다. 개선 후 같은 버전의 동일 재전송과 다른 내용의 재전송을 구분했다. 전환 전 manifest와 실제 ID·버전·상태·본문·tombstone을 대조하고, 누락이 있을 때 이전 alias가 유지되는 것을 확인했다. 전환 후 새 제목 검색 18건을 확인했고 이중 쓰기로 추가한 버전 3이 롤백 후에도 3/3 보였다.

검증 경계는 최대 5,000건의 합성 manifest이며 대규모 실서비스 전환에는 범위 분할이나 체크포인트가 필요하다. 쓰기 버전은 원천의 권위 있는 순서를 전제로 하며 전환 작업 소유자는 한 명으로 제한한다. 두 대상 이중 쓰기의 지속·재시도 보장과 롤백 윈도 종료 시점은 원천 전달자가 관리한다. alias의 삭제 필터는 검색에 적용한다. 직접 문서 조회의 접근 제어로 사용하지 않는다. 실서비스 무중단 시간, 네트워크 분할, 검색 TPS는 미측정이다.

```sh
node scripts/benchmarks/opensearch-rollover.mjs blind
node scripts/benchmarks/opensearch-rollover.mjs guarded
```

OpenSearch 2.19.4, Docker 2 CPU·1,200 MiB·힙 512 MiB, 루프백 단일 노드. 기준선 공개 커밋 `8676ec5`. [사전 기준](opensearch-rollover-plan.md) · [회차별 결과](evidence/opensearch-rollover.jsonl) · [OpenSearch alias 관리](https://docs.opensearch.org/latest/api-reference/index-apis/alias/)
