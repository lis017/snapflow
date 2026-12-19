# MySQL 100만 행 캠페인 이력 조회

기존 캠페인 목록은 계정의 전 항목을 반환한다. 대용량 순차 조회 계약을 별도로 만들고 OFFSET 구현 대안과 마지막 ID 커서를 같은 위치에서 비교했다. 예비 실행에서는 MySQL이 날짜 인덱스와 정렬을 선택했다. 정식 OFFSET 대조군에는 (계정, ID) 커버링 인덱스를 지정하고 읽어야 하는 50건에만 원본 테이블을 조인해 불필요한 비용을 제거했다.

| 같은 위치에서 50건 조회 | 커버링 OFFSET p95 중앙값 | ID 커서 p95 중앙값 |
| --- | ---: | ---: |
| 첫 페이지 | 6.264ms | 4.133ms |
| 45만 번째 다음 | 162.252ms | 3.208ms |
| 81만 번째 다음 | 283.845ms | 2.753ms |

각 셀은 독립 3회, 회당 저장소 명령 12개, 동시 작업자 최대 4개로 측정했다. 두 방법 모두 검증한 108/108 응답의 50개 ID와 순서가 일치했다. 가장 깊은 위치의 단일 EXPLAIN ANALYZE에서 OFFSET은 커버링 인덱스 810,050행을 지나갔다. ID 범위 조회는 MySQL이 기본 키 역방향 범위 스캔을 선택해 56행을 읽고 해당 계정의 50개만 반환했다. 이 행 수는 주 계정이 90%를 차지하는 고정 분포의 결과다.

`GET /api/campaigns/page?limit=50&before=...`는 항상 인증 계정의 데이터만 조회한다. 서버가 한 건 더 읽어 다음 커서의 존재를 결정한다. 첫 페이지 뒤 신규 행을 삽입하고 이전 커서로 이어서 읽어도 중복하지 않는지, 다른 계정이 같은 커서를 사용할 때 본인 데이터만 보이는지 검증했다. 커서는 임의 쪽 번호 점프나 조회 간 데이터 시점 고정을 제공하지 않는다. 이번 수치는 애플리케이션 저장소 호출과 JDBC 결과 변환 기준이며 HTTP 응답 지연은 미측정이다.

MySQL 8.4.13 Testcontainers, Docker DB 2 CPU·1GiB, 전체 100만 행 중 대상 계정 90만 행. 공개 기준선은 `8482b2e`.

```sh
sh backend/mvnw -f backend/pom.xml -B --no-transfer-progress -Dtest=CampaignPaginationLoadIT test
sh backend/mvnw -f backend/pom.xml -B --no-transfer-progress -Dtest=CampaignPaginationLoadIT -Dcampaign.page.guarded=true test
```

[실측 JSONL](evidence/campaign-pagination-load.jsonl) · [전후 EXPLAIN ANALYZE](evidence/campaign-pagination-plans.txt) · [MySQL 복합 인덱스](https://dev.mysql.com/doc/refman/8.4/en/multiple-column-indexes.html)
