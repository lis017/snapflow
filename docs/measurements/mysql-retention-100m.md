# MySQL 1억 행에서 만료 1천만 행 제거

로컬 MySQL 8.4.13에 이벤트 1억 행을 실제 적재했다. 비즈니스 데이터 이전은 없다. 보존기간이 끝난 하루의 1천만 행을 같은 테이블에서 제거하고, 동일 데이터를 다시 적재한 뒤 가장 오래된 파티션을 통째로 제거했다.

| MySQL 8.4.13, 같은 만료 구간 | 행 단위 DELETE | 파티션 제거 |
| --- | ---: | ---: |
| 시작 / 제거 / 보존 행 | 1억 / 1천만 / 9천만 | 1억 / 1천만 / 9천만 |
| SQL 명령 경과 | 12,903.496ms | 25.023ms |
| InnoDB redo 누적 카운터 차이 | 1,219,829,760B | 37,376B |
| 남은 날짜의 행 수·ID 범위·ID와 상태 합 일치 | 9/9 | 9/9 |

행 단위 기준의 실행계획도 PRIMARY 범위 접근과 p00만의 파티션 프루닝을 사용했다. 비용은 불필요한 날짜의 탐색이 아닌 1천만 행 각각의 삭제 기록에서 발생했다. DROP PARTITION에는 테이블 메타데이터 락이 필요하다. 의도적으로 열린 읽기 트랜잭션에서 세션 락 제한을 1초로 지정했고 클라이언트 경과 1,499ms에 오류 1205를 확인했다. 만료 파티션의 물리 행 1천만 건은 그대로였다. 락 해제 뒤 같은 작업이 성공했고, 완료 요청의 재전송은 다음 파티션을 건드리지 않았다.

가장 오래된 지정 파티션과 cutoff가 일치할 때만 진행한다. DDL 전에 보존일을 커밋해 영역 밖 신규 이벤트 유입을 막고, 읽기 뷰는 보존일 이전 데이터를 가린다. 이 순서 때문에 DDL이 타임아웃해도 만료 데이터는 논리적으로 숨겨진다. 기록은 append-only로 취급한다. 실험에서 현재 날짜의 새 행은 삽입을 허용하고 트랜잭션을 롤백해 비교 데이터를 유지했다. 인덱스·FK 요구가 다른 운영 테이블에 이 설계를 적용하려면 별도 모델링이 필요하다.

Docker 3 CPU·3 GiB, InnoDB 풀 1 GiB. 양쪽 모두 같은 컨테이너에서 시작 전 1억 행의 개수·범위·합계를 대조했다. 적재 및 첫 검증은 약 247초였다. 제거 수치는 각 조건 1회의 엔진 실측이다. redo는 격리 서버의 글로벌 카운터 차이이며 실제 운영 요청 지연과 볼륨 회수량은 미측정이다.

```sh
node scripts/benchmarks/mysql-retention/compare.mjs setup snapflow-retention-demo
node scripts/benchmarks/mysql-retention/compare.mjs baseline snapflow-retention-demo
node scripts/benchmarks/mysql-retention/compare.mjs guarded snapflow-retention-demo
node scripts/benchmarks/mysql-retention/compare.mjs stop snapflow-retention-demo
```

공개 기준선 `4ba4c97`. [실행계획과 실측 로그](evidence/mysql-retention-100m.jsonl) · [MySQL 파티션 프루닝](https://dev.mysql.com/doc/refman/8.4/en/partitioning-pruning.html) · [MySQL 락 타임아웃](https://dev.mysql.com/doc/refman/8.4/en/server-system-variables.html#sysvar_lock_wait_timeout)
