# MySQL 1천만 건 운영 이벤트 집계

720시간의 이벤트 집계는 시간·결과 커버링 인덱스를 사용해도 원본 이벤트 1천만 행을 읽었다. 읽기 화면은 시간·결과별 작은 롤업을 조회하고, 원본을 입력한 배치는 별도 작업에서 반영한다.

| 같은 2,880개 버킷 요청 | 커버링 직접 집계 | 시간별 롤업 |
| --- | ---: | ---: |
| 실제 스캔한 행, EXPLAIN ANALYZE | 10,000,000 | 2,880 |
| 4개 동시 세션의 회차별 p95 중앙값 | 2,799.601ms | 13.610ms |
| 합성 결과의 순서·개수·값 일치 | 12/12 | 12/12 |

로컬 MySQL 8.4.13, Docker DB 2 CPU·1.5 GiB, InnoDB 풀 384 MiB. 동일 컨테이너에 생성한 1천만 행과 같은 조회 범위를 사용했다. 조건별 3회, 회차당 4개 SQL 세션이 동시에 질의했다. p95는 이 표본 크기에서 각 회차의 최댓값이며 HTTP 지연은 미측정이다. 처음 100배치의 롤업 생성은 실행 클라이언트 기준 6.576초였다.

작업자가 커밋된 수집 배치 행을 잠그고, 해당 배치 집계와 처리 완료 표식을 같은 트랜잭션으로 저장한다. 배치 ID의 최대값을 체크포인트로 삼으면 뒤늦게 커밋된 낮은 ID를 빠뜨릴 수 있어 배치마다 적용 상태를 둔다. 아직 적용되지 않은 배치 수는 진행 뷰에서 확인할 수 있다. 화면에서 최신 집계와 진행 상태가 함께 필요하면 같은 읽기 트랜잭션에서 조회한다. 이미 공개한 배치의 원본 행은 수정하지 않는 계약이고, 롤업에는 비동기 갱신 지연이 생긴다.

- 잠긴 동일 배치에서 실제 InnoDB 대기 세션 2개를 확인했다. 두 호출이 원본 2행을 한 번만 반영했다.
- 높은 ID를 먼저 적용한 뒤 낮은 ID를 커밋했다. 집계 이후 확인 표식 쓰기에 실패를 주입해 롤업의 부분 증가 0행, 미완료 표식 유지, 재시도의 3행 반영을 검증했다.
- 마지막 10,000,005행의 직접 집계와 롤업의 2,880개 버킷을 다시 대조했다.

```sh
node scripts/benchmarks/activity-rollup/compare.mjs setup snapflow-rollup-example
node scripts/benchmarks/activity-rollup/compare.mjs baseline snapflow-rollup-example
node scripts/benchmarks/activity-rollup/compare.mjs guarded snapflow-rollup-example
node scripts/benchmarks/activity-rollup/compare.mjs stop snapflow-rollup-example
```

공개 기준선 `7c6f8cc`. 전용 레이블을 가진 네트워크가 비활성화된 로컬 MySQL만 대상으로 한다. [원본 결과와 전후 실행계획](evidence/mysql-activity-rollup.jsonl) · [MySQL INSERT SELECT](https://dev.mysql.com/doc/refman/8.4/en/insert-select.html)
