# Elasticsearch 감사 내보내기 일관성

운영 검색 결과를 여러 번 읽어 하나의 감사 내보내기로 합칠 때 인덱스 변경이 섞였다. 기존 조회는 한 페이지를 지원한다. 여기서 비교한 기준은 다중 페이지 확장 시 동일 정렬과 `search_after`만 적용한 대조군이다.

| 지표 | `search_after` | PIT + `search_after` |
|---|---:|---:|
| 첫 페이지 시점의 이벤트 누락 | 9/180 | 0/180 |
| 첫 페이지 이후 삽입 이벤트 혼입 | 18 | 0 |
| 중복 | 0 | 0 |
| 원본 ID와 정렬 순서 모두 일치 | 0/3 | 3/3 |

각 라운드에 실제 Elasticsearch 8.19.0 단일 노드와 합성 이벤트 60건을 사용했다. 첫 조회 후 미조회 이벤트 3건을 삭제하고 과거 시각의 이벤트 6건을 추가한 다음 refresh했다. 보조 정렬을 검증하기 위해 동시각 쌍을, 유형 필터를 검증하기 위해 다른 유형 이벤트를 포함했다. 테스트 프록시가 응답 사이에 변경을 실행한다. 조회 처리량, 인덱스 용량, 다중 노드 성능은 미측정이다.

운영 경로에서 동일 PIT의 가장 최근 ID와 Elasticsearch가 반환한 3개 정렬 값을 넘긴다. 최대 300건의 상한, 읽기 전체 제한시간, 기존 검색 동시 요청 제한을 둔다. 상한 초과는 422, 뒷 페이지 조회 실패는 503이며 둘 다 응답 결과를 반환하지 않는다. 정상·상한·HTTP 오류로 종료된 9/9 요청에서 실제 PIT 컨텍스트 해제를 확인했다. 네트워크가 끊긴 경우에는 30초 keep-alive가 만료되도록 뒀다. 감사 시점은 마지막 색인 refresh가 반영된 Elasticsearch 시점이다.

```sh
sh backend/mvnw -f ops-search/pom.xml -B --no-transfer-progress -Dtest=SearchSnapshotIT test
```

선행 기준 커밋은 `3d308c9`이며 실측 JSONL은 `evidence/elasticsearch-snapshot.jsonl`에 있다. GitHub Actions Operations validation에서 실행한다.

- [Elasticsearch 8.19 페이지 탐색](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/paginate-search-results.html)
- [Elasticsearch 8.19 PIT API](https://www.elastic.co/guide/en/elasticsearch/reference/8.19/point-in-time-api.html)
