# 결제 Saga 자동 회귀 테스트의 결함 검출

기존 시나리오 통과 여부로는 재시도 배치의 경계나 취소 의도 처리 규칙이 빠졌는지 알기 어려웠다. 하나의 결제 소스에서 규칙 하나씩 바꾼 합성 변형을 실행해 기존 테스트와 보강 테스트의 검출 여부를 직접 비교했다. 두 테스트는 원본에서 모두 통과했다.

| 의도적으로 바꾼 조건 | 기존 테스트 | 보강 테스트 |
| --- | --- | --- |
| 중복 영수증의 상태 전이 무시 조건 제거 | 검출 | 검출 |
| 취소 의도 검증 제거 | 미검출 | 검출 |
| 복구 스캔에서 초기 대기 상태 누락 | 미검출 | 검출 |
| 재시도 예정 시각을 포함하는 경계 제거 | 미검출 | 검출 |
| 복구 요청의 배치 상한 무시 | 미검출 | 검출 |
| 동일 시각 주문의 탐색 순서 역전 | 미검출 | 검출 |
| 재제출 주문의 금액 변경 허용 | 미검출 | 검출 |
| 검출 | **1/7** | **7/7** |

테스트는 한 배치에서 선택된 주문, 처리 시각 직전·정각, 같은 주문의 금액 변경, 취소 없는 환불 응답을 확인한다. 주문 상태·감사 기록·독립 원장의 부수효과와 금액을 함께 검증한다. 기존 흐름의 15개 장애 재생, 중복 실행기, 감사 쓰기 실패, 재시작 검증을 유지했다. GitHub Actions의 기존 결제 Saga 통합 테스트 단계가 보강된 수용 기준을 실행한다.

실제 MySQL 8.4.13 주문 DB 및 합성 결제원장 DB를 사용한다. Java 21·Testcontainers 환경에서 고정 시계와 동일 결함을 사용했으며, 두 군의 대상 Java 소스 해시는 동일하다. 결함은 독립 임시 소스 사본에만 주입했다. Maven 컴파일 오류나 DB 연결 오류는 검출로 집계하지 않는다. 기준선 금액 변경 사례의 로컬 DB 연결 오류는 같은 소스로 재실행했다. 기록의 elapsedMs는 컨테이너 시작과 Maven을 포함한 실행 감사용이며 비교 지표는 결함 검출이다. 실제 고객 결제와 PG 장애는 실험 범위 밖이다.

```sh
node scripts/verify-saga-mutations.mjs baseline 22fce0d
node scripts/verify-saga-mutations.mjs candidate
# 실패한 환경에서 한 사례만 다시 실행
node scripts/verify-saga-mutations.mjs baseline 22fce0d open_replay_amount_ignored

sh backend/mvnw -f ops-saga/pom.xml -B --no-transfer-progress -Dtest=SagaDrillIT -Dsaga.lab.guarded=true test
```

- [사전 수용 기준](payment-regression-plan.md)
- [전후 실행 결과](evidence/payment-regression.jsonl)
