# 알림 운영 검색 서비스

업무 서비스는 MySQL에 알림 결과와 Outbox를 기록하고 Kafka에 발행한다. 검색 서비스는 독립 소비 그룹으로 결과만 읽어 Elasticsearch에 저장한다. 업무 서비스는 검색 서비스와 Elasticsearch에 직접 요청하지 않는다.

| 경계 | 계약 |
|---|---|
| Kafka | 기본 토픽 `snapflow.reminder.outcomes.v1`, 독립 그룹 `snapflow-ops-search-v1` |
| 데이터 | 이벤트 ID·알림 종류·결과 코드·시도 횟수·시각과 결과 코드에서 생성한 정해진 운영 문구 |
| 재처리 | 이벤트 ID를 문서 ID로 사용해 `_create`의 충돌을 멱등 재전달로 처리. 쓰기 실패 중 소비 오프셋을 유지 |
| 요청 | 사설 `GET /operations/events?q=backoff&kind=VISIT&limit=20`, `X-Operations-Token` 필요 |
| 감사 내보내기 | 사설 `GET /operations/events/snapshot?q=backoff&kind=VISIT&limit=100`. 인덱스가 시점 일관적인 단일 응답을 반환한다. `limit` 최대 300, 초과 시 422로 범위를 줄여 다시 조회한다. |
| 상태 | `/livez`는 프로세스, `/readyz`는 Elasticsearch 읽기 경로를 확인 |

검색 서비스의 기본 HTTP 바인딩은 루프백이다. 컨테이너에서는 사설 네트워크에 연결한다. 관리 토큰은 `OPS_SEARCH_TOKEN`, Elasticsearch는 `ELASTICSEARCH_URL` 및 필요 시 `ELASTICSEARCH_AUTHORIZATION`, Kafka는 `KAFKA_BOOTSTRAP_SERVERS`로 설정한다. 실제 토픽에서 서비스할 때는 토픽 인증과 인덱스 읽기·생성 권한을 별도 제공한다. 실습의 Elasticsearch는 격리 네트워크에서 인증을 끈 단일 노드다.

```sh
docker build --provenance=false --sbom=false -t snapflow-operations:local .
docker build --provenance=false --sbom=false -t snapflow-ops-search:local ops-search
sh backend/mvnw -f ops-search/pom.xml -B --no-transfer-progress -Dtest=OperationsIsolationIT test
```

시험은 실제 업무 서비스·MySQL·Kafka·Elasticsearch·검색 서비스를 실행한다. 검색 JVM을 내려 업무 등록이 가능한지 확인하고, 인덱스 쓰기를 차단한 상태에서 소비 그룹 오프셋이 유지되는지 확인한다. 쓰기를 복구해 발행분 전부를 검색하고 같은 이벤트를 다시 보내 문서 수가 증가하지 않는지 검증한다. 토픽을 읽고 재생할 수 있는 기간은 Kafka 보존 설정으로 결정된다.

- [Elasticsearch 문서 생성 API](https://www.elastic.co/docs/api/doc/elasticsearch/v8/operation/operation-create)
- [Elasticsearch Bulk API](https://www.elastic.co/docs/api/elasticsearch/v8/operation/operation-bulk)
