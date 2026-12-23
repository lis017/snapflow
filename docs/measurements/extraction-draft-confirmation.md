# AI 신규 초안의 확정 후 수정 관찰

개발 M. 2026-12-23 19:08 KST 착수, 기준 `8ef6a55`. [MVP 설계](../../MVP-설계.md)는 파일럿 확인 화면의 수정률을 기록하도록 정했다. 기존 지표는 모델 호출과 토큰을 다뤄 어떤 제안값의 재확인이 필요했는지 판단할 수 없었다. [사진 등록 요청 #22](https://github.com/lis017/snapflow/issues/22)와 관련된 내부 개선이다.

## 선택과 집계 범위

- 등록 화면은 사용자가 처음 본 AI 초안과 실제 제출할 값을 비교한다. 이름·상태·방문일·리뷰 마감일·재지원 가능일 순으로 유지, 미기입, 누락 보완, 값 정정, 값 삭제를 표시하는 코드 5개만 전송한다. 이름을 제출할 때 적용하는 공백 정리와 초안 비교 기준을 맞춘다. 원본 사진·문자·근거 인용·필드 값은 계측 항목에 넣지 않는다.
- 서버는 기존 등록 멱등 키가 있는 신규 등록에서만 올바른 단일 `v1` 헤더를 받는다. 유효하지 않거나 모르는 버전의 보고는 무시한다. 실제 신규 행이 커밋된 뒤 고정 Micrometer 카운터를 올린다. 같은 키 재요청, 충돌, 롤백, 수동 등록, 기존 항목 수정, 초안 취소는 집계 범위에서 빠진다.
- 브라우저 클릭만 세는 대안은 등록 실패나 중복을 포함할 수 있고, 원본·초안 임시 저장은 개인정보와 삭제 정책 범위를 넓힌다. 필드의 상태만 사용하는 방식은 DB 스키마와 기존 API 응답을 유지하고, 수집된 결과의 조작 가능성과 미수집 사용자를 감수한다.
- 확인 완료 카운터의 `changed`는 필드 하나라도 보완·정정·삭제한 사용자 수정이다. `unchanged`는 나머지다. 초기 제안값의 필드 정정률이 필요하면 필드별 `corrected / (kept + corrected + cleared)`를 사용한다. `filled`는 별도로 초기 누락을 채운 경우다. 확인하지 않고 나간 사용자와 이전 UI의 무보고 저장은 분모에서 빠진다. 제품 모델의 정답률, 화면 이탈률, 운영 사용자 수정률은 미측정이다.

## 전후 비교

| 같은 390px Chromium, 실제 Spring/H2, 합성 모델 응답 | 기존 | 변경 |
| --- | ---: | ---: |
| DB에 신규 등록된 행 | 4 | 4 |
| AI 신규 확정 저장 관찰 (수정 1·유지 1) | 0 | 2 |
| 필드 상태 관찰 (5개 × 2건) | 0 | 10 |
| 최초 저장의 같은 키 재요청 / 다른 본문 재요청 | 201 같은 ID / 409 | 201 같은 ID / 409 |

텍스트 초안은 방문일 삭제·리뷰 마감일 정정·재지원일 보완을 수행했다. 사진 초안의 장문 이름에 줄바꿈이 있어 브라우저 입력에서 제거됐지만, 표시된 값을 그대로 저장해 사용자 정정으로 집계하지 않았다. 초기 미기입 상태도 구분됐다. 중복 경고를 보고 기존 체험단을 수정한 세션·취소·직접 등록·형식 오류 보고·멱등 재시도에서 추가 집계는 0건이었다. Spring 통합 테스트는 등록 트랜잭션이 실행된 뒤 외부 테스트 트랜잭션에서 롤백해 DB 행과 카운터가 남지 않는지, 정상 재시도에서 한 건만 기록하는지 확인한다.

## 수집과 재현

`snapflow_extraction_confirmations_total{result="changed|unchanged"}`와 `snapflow_extraction_confirmation_fields_total{field,result}`를 기존 운영 전용 Prometheus 포트에서 노출한다. 계열 27개를 0으로 초기화하므로 첫 파일럿 저장 전에 scrape가 가능하다. 라벨에 ID 또는 사용자 데이터는 없다. 수치는 클라이언트가 보고한 확정 저장을 대상으로 프로세스 카운터에서 집계한다. 이 계측은 운영에 배포하지 않았으며, 비공개 scrape 연결과 시작 전 샘플 수집이 필요하다. 사용 전 포트가 비활성화된 기본 설정과 공개 접근 권한은 그대로 유지한다.

JDK 21, Node 24, Chrome/Chromium과 격리된 두 checkout을 사용한다. 두 checkout에서 각각 백엔드를 `mvnw -Pbrowser-workspace -DskipTests package`로 빌드하고 프런트에서 `npm ci`, `npm run build`를 실행한다. 변경 checkout 루트에서 아래 명령을 실행한다. `JAVA_HOME`, `BROWSER_EXECUTABLE`을 환경에 지정한다. 스크립트가 메모리 DB, 루프백 HTTP와 루프백 관리 포트를 열고 종료한다. 공급자와 메일은 비활성화한다.

```text
node frontend/scripts/draft-confirmation-metrics.mjs baseline PATH_TO_8EF6A55
node frontend/scripts/draft-confirmation-metrics.mjs candidate
```

롤백 회귀는 백엔드에서 `mvnw -Dtest=SchedulerApplicationTests#draftConfirmationCountsACommittedRegistrationOnlyOnce test`로 확인한다.
