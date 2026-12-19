# 캠페인 상태 전이 감사 로그

등록·상태 변경·삭제 뒤 최종 행만 보면 삭제된 캠페인의 상태 전이를 복원할 수 없다. 캠페인과 감사 이벤트를 같은 Spring 트랜잭션에서 기록한다. 기존 계정 행 잠금 아래 이전 상태를 읽어 동시 쓰기의 전이 순서를 보존한다. 이미 처리된 등록 키나 기존과 같은 상태의 수정에는 감사 행을 더하지 않는다.

| 동일한 인증 요청 흐름 | 기준선 | 개선 |
| --- | ---: | ---: |
| 리소스 삭제 뒤 복원 가능한 등록·변경·삭제 | 0/3 | 3/3 |
| 감사 이력 API 응답 | 405 | 200 |
| 타 계정이 볼 수 있는 감사 행 | 해당 경로 없음 | 0 |
| 실패한 감사 삽입이 남긴 상태 변경 | 해당 경로 없음 | 0/1 |
| 실패를 해소한 뒤 상태와 감사가 함께 반영된 재시도 | 해당 경로 없음 | 1/1 |

등록과 같은 키 재전송, 상태 변경과 같은 상태 재전송, 다른 계정의 수정 요청, 삭제를 차례로 재생했다. 정상 전이가 세 건만 남는지와 독립 계정의 조회를 확인했다. 별도 테스트에서 DB 제약으로 감사 삽입 한 건을 거부해 캠페인 상태와 이력이 함께 유지되는 것을 봤고, 제약을 제거한 뒤 두 값이 한 번 바뀌었다.

사용자 계정 삭제 시 전이 행도 제거한다. 본문, 이메일, 등록 키는 감사 모델에 저장하지 않는다. 응답은 작업 유형, 전후 상태, 시각만 노출하며 인증한 계정과 캠페인으로 조회를 제한한다. 이전 버전에서 생성된 캠페인의 과거 상태는 역으로 채우지 않는다. 이 이력은 애플리케이션의 쓰기 경로를 검증하며 DB 관리자 권한에 대한 변경 감지 범위는 포함하지 않는다.

```sh
# 공개 기준선 2c9dbde에서
sh backend/mvnw -f backend/pom.xml -B --no-transfer-progress '-Dtest=SchedulerApplicationTests#auditLifecycleCanBeReconstructedAfterDeletion' -Dcampaign.audit.baseline=true test
# 개선 후
sh backend/mvnw -f backend/pom.xml -B --no-transfer-progress -Dtest=SchedulerApplicationTests test
```

정량 결과는 H2·MockMvc의 실제 서비스 트랜잭션과 합성 계정에 한정한다. 등록 브라우저 검증은 루프백 MySQL과 Chromium에서 별도로 실행한다. [수용 기준](campaign-audit-plan.md) · [실측 JSONL](evidence/campaign-audit.jsonl)
