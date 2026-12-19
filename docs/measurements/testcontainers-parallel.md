# Testcontainers 브로커 통합 테스트 병렬 실행

[비교 계획](testcontainers-parallel-plan.md) · [실측 JSONL](evidence/testcontainers-parallel.jsonl)

## 관측 결과

| 구성 | Maven 경과 각 회차 | 중앙값 | 실패한 테스트 메서드 |
| --- | --- | ---: | ---: |
| 공유 DB · 직렬 | 46.53 · 46.57 · 46.34초 | 46.53초 | 0/6 |
| 공유 DB · 병렬 | 29.19 · 29.07 · 28.71초 | 29.07초 | 6/6 |
| DB·계정 분리 · 직렬 | 47.44 · 47.55 · 47.34초 | 47.44초 | 0/6 |
| DB·계정 분리 · 병렬 | 36.56 · 37.26 · 36.17초 | 36.56초 | 0/6 |

- 기존 직렬(공유 DB)과 개선 병렬(격리 DB)에서 전 과정이 완료됐다. Maven 실행부터 종료까지 중앙값은 **46.53초 → 36.56초(21.4% 감소)**였다. 같은 격리 구현을 직렬과 병렬로 비교하면 **47.44초 → 36.56초(22.9% 감소)**였다. 조기 실패한 공유 DB 병렬 시간은 단축률에 사용하지 않았다.
- 병렬 실행에서 두 시나리오가 outbox 트랜잭션을 커밋한 뒤 동시에 개수를 확인했다. 공유 DB에서는 두 시나리오가 각각 2건을 읽어 실패 **6/6**이었다. 분리 뒤에는 각자 1건만 읽었고 실패 **0/6**이었다. 전체 실패율이 아닌 동기화된 두 시나리오의 관측이다.
- 개선 병렬에서 MySQL 시작 중앙값은 **9.15초**, 스키마·계정 생성 및 양방향 접근 차단 확인은 **0.71초**였다. 이 구간에는 첫 Docker·Ryuk 연결도 포함된다. MySQL은 두 테스트의 공통 선행 단계로 남는다. 브로커 기동 중앙값은 Kafka 2.63→2.81초, RabbitMQ 4.65→5.72초였다(기존 직렬→개선 병렬). 전체 시간과 브로커별 기동시간을 분리해 기록했다.

## 설계와 재현

같은 MySQL 컨테이너 안에 Kafka용과 RabbitMQ용 데이터베이스 및 접속 계정을 생성했다. 기존 전역 삭제를 없애고 시작 시 빈 outbox와 수신 이력을 확인한다. 각 계정이 다른 쪽 데이터베이스를 선택하면 MySQL이 오류 1044로 거부해야 한다. Kafka와 RabbitMQ는 각 테스트가 독립 컨테이너로 띄운다. 기존 장애 주입, 복구, 중복 수신 방지, 메시지 격리와 트랜잭션 롤백의 단언은 유지했다.

Testcontainers JUnit 확장의 병렬 실행 제약을 피하기 위해 두 테스트가 공유하는 MySQL의 생명주기를 클래스에서 직접 관리한다. CI에서 이 클래스만 JUnit 작업자 2개로 실행하고, RabbitMQ 재시도 격리 실험은 별도 단계로 검증한다. [Testcontainers JUnit 확장](https://java.testcontainers.org/test_framework_integration/junit_5/) · [JUnit 병렬 실행](https://docs.junit.org/5.12.2/user-guide/#writing-tests-parallel-execution)

로컬 측정 커밋 `c26ebf0`·`586d35a`. 공개 대응 커밋은 기준 `127d647`, 개선 `1bbac3a`다. Windows Docker Desktop 28.3.3(할당 12 CPU, 약 15.6 GiB), Java 21.0.1, MySQL 8.4.13, Kafka 4.2.0, RabbitMQ 4.2.4에서 실행했다. 이미지를 받아두고 두 체크아웃에서 먼저 한 번 테스트를 돌려 컴파일과 의존성 다운로드를 끝냈다. 이후 실행마다 새 Maven 프로세스와 새 컨테이너를 사용하고 네 조건의 순서를 바꿔 각각 세 번 비교했다. 병렬 실행의 동기화 지점은 잠재적인 공유 데이터 결함을 재현하기 위한 실험 조건이다.

```sh
git worktree add --detach ../snapflow-tc-baseline 127d647
(cd ../snapflow-tc-baseline/backend && sh ./mvnw -B --no-transfer-progress -Dtest=ReminderBrokerIT test)
(cd backend && sh ./mvnw -B --no-transfer-progress -Dtest=ReminderBrokerIT test)
node scripts/measure-broker-parallel.mjs ../snapflow-tc-baseline /tmp/snapflow-tc-results
```

재현 명령은 새 결과 디렉터리에 Maven 로그를 남긴다. 공개 JSONL은 실행시간·단계·실패 수·DB별 pending 건수만 포함한다. GitHub Actions의 Ubuntu 실행에서도 두 시나리오 모두 통과했고 양쪽 outbox는 각각 한 건이었다. CI 시간은 로컬 중앙값에 합산하지 않았다. [CI 실행](https://github.com/lis017/snapflow/actions/runs/50422980882)
