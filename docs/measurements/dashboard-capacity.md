# 목록·통계 혼합 부하와 과부하 복구

2026-12-24 11:26 KST 착수. 성능·L. 백엔드 판단과 검증 근거를 남기는 직접 요청이다. 서버 처리에 대한 실제 운영 피크 관측치는 없었다. [Issue #59](https://github.com/lis017/snapflow/issues/59)

## 발견과 선택

- 공개 기준선 `fa9c5c1`의 로그인 뒤 목록과 통계는 각각 `GET /api/campaigns/page?limit=50`과 `GET /api/campaigns/statistics?month=2027-01`을 사용한다. 집계와 목록은 Hikari 풀을 공유한다.
- 기준 통계 실행계획은 계정 인덱스로 15만 행을 읽고 임시 테이블을 사용했다. 계정·상태·등록 시각 커버링 인덱스는 인덱스에서 바로 집계한다. 해당 실행계획의 최상위 actual time은 단발 표본 365→47.5ms였다. 같은 15만 엔트리를 읽는다.
- 커버링 인덱스와 통계 동시 실행 제한만 넣은 첫 후보는 혼합 120요청/초에서 유효 446건만 처리했다. MySQL 프로세스 목록에서 계정 2의 목록 조회가 동시에 연결을 점유했다. 첫 페이지는 기본 키로 뒤에서부터 300,051행을 읽었고, 계정 1의 예시 커서는 250,050행을 읽었다. 기존 `(owner_id, id)` 인덱스를 지정한 두 경우 모두 51행에서 끝났다. 이 행 수는 합성 데이터 배치의 실제 실행계획 표본이다.
- MySQL `INDEX` 힌트로 기존 인덱스의 계정 범위에서 목록과 이어 보기를 처리한다. 권한·반환 JSON·정렬과 커서 계약을 유지했다. Flyway V15는 MySQL에서 동시 DML을 허용하는 온라인 보조 인덱스를 만들고 세션의 메타데이터 락 대기를 적용 중 5초로 제한한다. 동일한 가시 인덱스를 사전 설치한 경우 V15가 채택하고, 정의가 다르면 시작을 중단한다. 메타데이터 락 시간은 락 획득 대기의 상한이며, 전체 인덱스 생성 시간의 상한은 아니다. [MySQL 온라인 DDL](https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html)
- 인스턴스마다 통계 집계를 기본 3건으로 제한한다. 인증과 월 검증을 통과한 요청이 슬롯을 얻지 못하면 즉시 503을 받는다. 슬롯은 집계 성공과 예외에서 반환된다. 통계 화면에는 이미 오류와 수동 재시도 경로가 있다. 풀 확장은 CPU가 포화된 DB에 쿼리를 추가하고, 캐시·롤업은 수정과 삭제 이후 정합성 유지가 필요해 이 후보에서 제외했다. [Google SRE 과부하 검증 기준](https://sre.google/sre-book/addressing-cascading-failures/)

## 측정

Docker Desktop Linux VM 12 vCPU·15.57GiB, 앱·MySQL·k6 각각 2 CPU·1GiB. 앱은 Java 21, 힙 256–512MiB, Hikari 연결 상한 10. DB는 MySQL 8.4.13, 부하 도구는 k6 0.50.0이다. 계정 4개에 각 15만 행을 시드했다. 계정별 통계는 1월 등록 10만 건, 등록 시각 미기록 2만 5천 건, 네 상태 각각 3만 7천 5백 건이다.

매 회 새 앱 프로세스에서 로그인, 다른 계정 상세 404, 첫·후속 커서, 월 집계 결과를 먼저 확인했다. 이어 40 → 120 → 240 → 480 → 40 요청/초의 개방형 부하를 구간당 15초, 구간 사이 최대 3초의 정리 시간으로 발행했다. 목록 75%와 통계 25%를 네 계정에 순환 배정했다. 성공은 HTTP 200과 응답 결과가 모두 맞는 경우다. 요청 시간 제한은 2.5초이고 유효 응답의 p95/p99와 별도로 발사하지 못한 요청을 기록한다. 구간 경계에서 k6가 한 건 더 발행한 경우 실제 집계 수를 쓴다.

40·120요청/초와 복구 구간은 각 엔드포인트의 유효 응답률 99% 이상과 p95 250ms 이내를 목표로 잡았다. 240·480요청/초에서는 목록 유효 응답률 99% 이상과 p95 500ms 이내를 요구하고 통계의 503과 타임아웃을 구분했다. 모든 구간의 잘못된 200 응답 허용치는 0건이다.

### 같은 부하의 전후 결과

각 조건을 두 번 실행했다. 범위는 두 번의 최솟값과 최댓값이다. p95는 유효 응답으로 계산했으며 유효 응답 0건이면 산출할 수 없다.

| 부하 | 전체 유효 응답 전 → 후 | 목록 유효 응답 전 → 후 | 목록 p95 전 → 후 | 통계 p95 전 → 후 | 시간 제한·전송 실패 전 → 후 | 미발사 전 → 후 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 40/s | 64–123 → 601 | 57–101 → 450 | 2,054–2,376 → 7.02–8.96ms | 2,266–2,441 → 58.99–86.06ms | 418–478 → 0 | 59 → 0 |
| 120/s | 0–6 → 1,800–1,801 | 0–6 → 1,350 | 2,110.94¹ → 3.46–3.48ms | — → 57.79–58.05ms | 1,616–1,621 → 0 | 178–180 → 0 |
| 240/s | 0 → 3,247–3,303 | 0 → 2,700 | — → 8.93–11.90ms | — → 94.48–110.82ms | 1,800 → 0 | 1,800–1,801 → 0 |
| 480/s | 0 → 5,879–5,969 | 0 → 5,400 | — → 24.45–25.97ms | — → 108.97–151.47ms | 1,800 → 0 | 5,400–5,401 → 0 |
| 복구 40/s | 0 → 601 | 0 → 450 | — → 2.09–2.16ms | — → 43.53–45.27ms | 540–541 → 0 | 60 → 0 |

¹ 한 회차에서 유효했던 6건의 표본이다.

480/s에서 목표 목록 부하는 360/s였고 두 회차 모두 5,400/5,400을 처리했다. 목록 p99는 38.06–38.73ms였다. 목표 통계 부하 120/s에서는 479–569건이 성공했고 1,231–1,322건이 HTTP 503이었다. 240/s에서는 통계 547–603건 성공, 297–354건이 HTTP 503이었다. 개선 후 잘못된 200 응답, 시간 제한·전송 실패, 미발사 모두 0건이었다.

같은 최종 이미지에서 통계 상한만 200으로 올린 비교를 한 번 실행했다. 120/s에서는 1,801건을 모두 처리했지만, 480/s에서는 목록이 317건에 그쳤고 유효 응답 p95는 2,419.42ms였다. 이때 전체 미발사 5,195건과 시간 제한·전송 실패 1,616건을 기록했다. 이어진 40/s 복구 구간의 목록 p95는 584.32ms였다. 통계 503을 수용하는 대신 목록 지연이 전파되는 것을 막는 데 동시 실행 상한이 기여했다.

### 새 앱에서 60초 급증

정상 스모크 직후 480/s를 바로 60초 동안 발행했다. 목록 유효 응답 21,417건, p95 464.67ms, p99 1,055.81ms였고 목록 시간 제한이 2건 있었다. 통계는 유효 2,384건과 503 4,756건이었다. k6의 동시 실행 슬롯 부족으로 전체 미발사가 242건 있었다. 이 실행은 무전송실패 기준을 통과하지 못했으며, 480/s를 장시간 수용한다고 판정할 근거에서 제외한다. 이후 40/s를 60초 동안 발행한 복구 구간은 2,401/2,401 유효 응답, 미발사 0건, 목록 p95 2.47ms, 통계 p95 52.24ms였다.

[원시 k6 요약·쿼리 실행계획](evidence/dashboard-capacity/)

## 재현

기준과 후보를 별도 로컬 Docker 이미지로 빌드하고 저장소 루트에서 실행한다. 로컬 전용 포트 28474의 합성 환경을 생성한다. 기존 운영 또는 스테이징에 요청을 보내지 않는다. 측정 중 같은 호스트에서 이미지 빌드나 회귀 테스트를 돌리면 결과가 달라질 수 있다.

```powershell
./scripts/benchmarks/dashboard-capacity/run.ps1 init -Image snapflow-capacity-base:fa9c5c1
./scripts/benchmarks/dashboard-capacity/run.ps1 baseline -Image snapflow-capacity-base:fa9c5c1 > baseline.json
./scripts/benchmarks/dashboard-capacity/run.ps1 candidate -Image snapflow-capacity-final:local > candidate.json
./scripts/benchmarks/dashboard-capacity/run.ps1 query-only -Image snapflow-capacity-final:local > query-only.json
node scripts/benchmarks/dashboard-capacity/summarize.mjs baseline.json query-only.json
node scripts/benchmarks/dashboard-capacity/summarize.mjs --check candidate.json

$env:LAB_RATES = '480,40'
$env:LAB_DURATION = '60'
./scripts/benchmarks/dashboard-capacity/run.ps1 candidate -Image snapflow-capacity-final:local > sustained.json
node scripts/benchmarks/dashboard-capacity/summarize.mjs sustained.json
Remove-Item Env:LAB_RATES, Env:LAB_DURATION

./scripts/benchmarks/dashboard-capacity/run.ps1 stop
```

두 번째 기준 실행은 동일 테이블의 통계 커버링 인덱스를 invisible로 전환한다. 읽기 시 옵티마이저에서 제외되고 쓰기 유지 비용은 남는다. 이번 부하에서 데이터를 쓰는 요청은 없었다. 쓰기 처리량, 실제 사용자 계정 분포, 운영 멀티 인스턴스 용량은 미측정이다.
