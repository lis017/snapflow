# 합성 결제 Saga·대사·감사 기록

[비교 계획](payment-saga-plan.md) · [회차별 실측](evidence/payment-saga.jsonl)

| 동일 장애 · 조건별 3회 | 직접 처리의 불일치 | Saga의 불일치 |
| --- | ---: | ---: |
| 캡처 커밋 뒤 응답 유실 | 3/3 | 0/3 |
| 캡처 응답 유실 뒤 취소 | 3/3 | 0/3 |
| 보상 환불 일시 실패 | 3/3 | 0/3 |
| 환불 응답 유실·콜백 중복·역순 | 3/3 | 0/3 |
| 발송 전 취소 | 0/3 | 0/3 |
| 합계 | **12/15** | **0/15** |

불일치 판정은 주문 기대 상태·공급자 순금액·영구 원장 효과 수를 모두 대조했다. 대조 구현은 초기 응답과 콜백 도착 순서로 상태를 확정했다. 공개 개선 코드에는 같은 공급자 이력과 장애를 사용하는 직접 처리 대조군도 남겼다.

주문 캡처 의도를 로컬 트랜잭션에서 먼저 커밋하고, 별도 원장의 효과를 주문 ID와 작업 종류로 멱등 처리한다. 타임아웃은 결과 불명으로 남긴다. 주문 취소 뒤 원장에서 캡처를 확인하면 환불을 진행한다. 재시도 시각과 공급자 버전을 저장하고, 이미 처리한 버전과 늦은 상태는 감사 기록으로 남기되 확정 상태는 유지한다.

- 두 실행기가 같은 캡처를 요청했을 때 공급자 호출 2회, 영구 원장 효과 1건이었다. 잘못된 금액의 수신 결과를 거절했고 새 실행기에서 주문 상태를 읽어 확인했다.
- 응답이 유실된 주문은 새 실행기가 재시도 시각 전에는 선택하지 않고, 기한이 지난 뒤 대사해 추가 캡처 호출 없이 해결했다.
- 감사 테이블 쓰기를 막았을 때 주문 변경도 함께 롤백됐다. 쓰기 복구 후 상태와 감사 행을 함께 커밋했고, 조건별 최종 상태를 이력으로 재구성했다.

MySQL 8.4.13 컨테이너 두 곳과 Java 21에서 합성 공급자·고정 시각으로 검증했다. 각 원장은 자기 로컬 트랜잭션을 사용한다. 실제 카드 결제, 운영 업무 시간, 감사 저장소의 변조 방지 및 장기 재시도 정책은 실측 범위 밖이다. 새 실행기는 제한된 목록을 읽는 대사 함수를 사용하며 이 실험은 주기 실행 인프라를 만들지 않는다.

로컬 기준 2fab1a5, 공개 대응 a279088. 공개 개선 48bcb25에서 양쪽 조건을 반복했다.

```sh
sh backend/mvnw -f ops-saga/pom.xml -B --no-transfer-progress -Dtest=SagaDrillIT -Dsaga.lab.guarded=false test
sh backend/mvnw -f ops-saga/pom.xml -B --no-transfer-progress -Dtest=SagaDrillIT -Dsaga.lab.guarded=true test
```

[GitHub Actions Verify](https://github.com/lis017/snapflow/actions/runs/50453393597) · [Saga 오케스트레이션](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/saga-orchestration.html)
