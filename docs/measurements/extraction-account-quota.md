# AI 초안의 계정별 공급자 호출 상한

개발·M. 2026-12-23 16:26 KST 착수. 기준은 `eb96ced`이다. 사진 등록 파일럿의 활성화 절차에는 계정별 모델 호출 상한을 확인하는 단계가 있었다. 같은 유효 입력 6건에서 기존 Spring HTTP 경로가 외부 대역을 6번 호출한 것을 재현했다. [사진 등록 요청](https://github.com/lis017/snapflow/issues/22)

## 선택과 경계

Spring Security에서 확인한 계정 ID를 사용한다. 기존 MySQL에 계정별 현재 UTC 날짜와 호출 수를 한 행으로 보관한다. 첫 행을 보장한 뒤 상한 미만 또는 새 날짜인 경우에만 조건부 갱신한다. 갱신 결과가 없으면 HTTP 429를 반환하고, 입력 화면에서 직접 등록으로 전환할 수 있다.

같은 요청의 저비용 모델과 폴백 모델은 각각 호출 슬롯을 사용한다. 이미지나 요청의 검증을 통과한 뒤, 공급자 호출 직전에 짧은 별도 트랜잭션으로 차감한다. 네트워크 오류는 이미 공급자가 요청을 받았을 수 있어 차감을 되돌리지 않는다. 기존 날짜의 늦은 요청은 앞서 열린 다음 UTC 날짜를 덮을 수 없다. 한 계정 한 행을 유지하며 계정 삭제 시 함께 삭제한다.

프로세스 내 카운터는 재시작이나 두 인스턴스 사이에서 합계가 달라질 수 있다. 공급자 프로젝트 지출 한도는 공용 지출을 관리할 수 있으며 앱 사용자의 일일 호출은 앱에서 제어한다. 기본값은 계정당 UTC 하루 20회다. 운영 키, 실제 과금 및 모델 응답 정확도는 이 검증에 포함하지 않았다.

## 확인 결과

| 조건 | 허용 | 거절 | 모의 공급자 호출 |
| --- | ---: | ---: | ---: |
| 기존 Spring HTTP · 같은 유효 텍스트 6건 | 6 | 0 | 6 |
| 변경 Spring HTTP · 한도 3, 같은 유효 텍스트 6건 | 3 | 3 | 3 |
| MySQL 8.4.13 · 두 연결 풀과 두 트랜잭션 인스턴스에서 같은 계정 12건 동시 예약 | 3 | 9 | 예약 경로만 확인 |

Spring HTTP에서는 실제 응답 계약과 입장 차단을 모의 예약 서비스 및 모의 공급자로 확인했다. MySQL 검증에서는 실제 Flyway 마이그레이션, 독립 연결 풀, 동시 시작, 다른 계정의 성공, UTC 날짜 전환, 이전 날짜 요청 차단 및 계정 삭제를 확인했다. 월 지출과 사용자 이탈률은 미측정이다.

## 재현

```sh
cd backend
./mvnw -B --no-transfer-progress -Dtest=ExtractionContractTests,ModelRoutingReplayTests,ExtractionCallQuotaIT test
```

HTTP 기준선과 변경 후 로그의 요청 및 결과다. 공급자 사용 없이 실행한다.

기준 커밋에서 기존 `ExtractionController`를 `MockMvcBuilders.standaloneSetup`에 연결한다. `MockRestServiceServer`에 `responses-completed.json` 응답을 6회 기대하도록 등록한다. 변경 후의 `quotaPreventsExtraProviderRequestsAtTheHttpBoundary`와 동일하게 `가상 체험단 선정 안내`를 6회 전송해 응답 상태와 공급자 대역 호출을 대조한다.

```text
EXTRACTION_QUOTA_BASELINE attempts=6 provider=6 admitted=6 denied=0
EXTRACTION_QUOTA_GUARDED attempts=6 provider=3 admitted=3 denied=3
EXTRACTION_QUOTA_CONCURRENCY attempts=12 instances=2 admitted=3 denied=9
```
