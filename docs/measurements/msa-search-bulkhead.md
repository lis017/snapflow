# MSA 검색 응답 지연의 전파 격리

[사전 수용 기준](msa-search-bulkhead-plan.md) · [회차별 로그](evidence/msa-search-bulkhead.jsonl)

| 구성 | 250ms 안 liveness | Elasticsearch에 도달한 검색 | 검색 HTTP 503 | 응답 경과 p95 중앙값 |
| --- | ---: | ---: | ---: | ---: |
| 소스 개선 전 | 0/36 | 24 | 0/24 | 1461ms |
| 개선 코드 · 상한 8·예산 3초 | 0/36 | 24 | 0/24 | 1459ms |
| 개선 코드 · 상한 2·예산 300ms | 36/36 | 6 | 24/24 | 314ms |

검색 서비스의 Tomcat 작업자 8개에 검색 8건을 동시에 넣었다. 시험 프록시는 실제 Elasticsearch 응답의 첫 바이트를 보낸 뒤 1.4초간 본문을 멈췄다. 검색 RPC가 작업자를 점유하자 같은 프로세스의 liveness 요청도 제한시간 안에 응답하지 못했다.

유효한 검색 요청에만 대기 없는 permit을 적용하고 조회 초기화부터 본문 수신까지 같은 응답 예산을 쓴다. 예산을 넘으면 HTTP 교환의 취소를 요청한다. 상한에 걸리거나 downstream이 늦은 검색은 503과 Retry-After로 응답한다. 호출 취소 뒤 Elasticsearch 내부 작업이 즉시 중단되는지는 측정하지 않았다. p95 비교의 개선군은 정상 검색 결과 대신 지연된 검색의 503 응답시간을 뜻한다.

Kafka 투영은 검색 permit을 거치지 않는다. 조회 장애가 활성화된 각 실험에서 합성 이벤트와 같은 ID의 재전달을 보냈고 커밋 오프셋 3·5·7을 확인했다. AWS 등 외부 리소스 없이 검색 서비스를 재시작한 뒤 Elasticsearch의 Kafka 레코드 7건은 고유 문서 4건으로 유지됐다. 첫 기동 시 인덱스 초기화가 300ms를 넘는 경우가 있어, 실제 ready 응답 200 이후에 부하를 시작했다.

Windows Docker Desktop, Kafka 4.2.0, Elasticsearch 8.19.0 및 별도 ops-search 서비스로 조건별 3회 실행했다. 실제 검색 말단을 인위적으로 지연시킨 단일 인스턴스 실험이다. 운영 기본값은 SEARCH_MAX_CONCURRENT=4와 SEARCH_DEADLINE=1s다. 공개 기준은 deffc3a, 개선은 be25748이다.

```sh
sh backend/mvnw -f ops-search/pom.xml -B --no-transfer-progress -Dtest=SearchBulkheadIT -Dsearch.lab.guarded=false test
sh backend/mvnw -f ops-search/pom.xml -B --no-transfer-progress -Dtest=SearchBulkheadIT -Dsearch.lab.guarded=true test
```

[GitHub Actions](https://github.com/lis017/snapflow/actions/runs/50452661548) · [JDK HTTP 취소 동작](https://docs.oracle.com/en/java/javase/21/docs/api/java.net.http/java/net/http/HttpClient.html)
