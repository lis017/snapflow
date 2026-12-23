# AI 초안 분석 대기 중 사용자 전환

결함·S. 2026-12-23 15:56 KST 착수. 비교 기준은 사진을 고르면 분석이 시작되는 흐름을 포함한 `f228253`이다. 390px 모바일에서 합성 분석 응답을 보류하자 텍스트와 사진 경로 모두 취소와 직접 등록이 비활성화됐다. 내부 검증에서 발견했고 실제 사용 빈도는 미측정이다. [관련 이슈](https://github.com/lis017/snapflow/issues/24)

두 버튼을 켜기만 하면 뒤늦게 성공한 응답이 다시 AI 초안 편집 화면을 열 수 있다. 기존 API의 `AbortSignal` 지원을 재사용해 화면에서 이탈하면 브라우저 요청을 취소하고, 이미 진행 중인 비동기 결과는 화면에 반영하기 전에 취소 상태를 확인한다. 이미지 변환 중 이탈한 경우에는 분석 요청 전에 마친다. 브라우저 요청 취소 이후에도 이미 시작한 공급자 처리와 과금이 완료될 수 있다.

## 같은 합성 응답 경계의 비교

같은 Chromium 390px, JDK 21 및 격리 MySQL 8.4.13에서 텍스트와 사진 각각의 취소·직접 등록 경로 4건을 검사했다. Playwright가 같은 초안을 반환할 준비를 마친 상태에서 응답만 보류하고 대기 중 버튼 상태를 확인했다.

| 지표 | 기존 | 변경 |
| --- | ---: | ---: |
| 대기 중 실행 가능한 이탈 동작 | 0/4 | 4/4 |
| 응답을 풀었을 때 표시된 AI 초안 | 4/4 | 0/4 |
| 사용자 확인 전 저장 | 0 | 0 |

변경 후보에서 네 브라우저 요청의 취소 이벤트를 확인했다. 일반 초안 검토·명시적 저장, 사진의 직접 분석과 표 편집, 중복 후보, 스크린샷 가림, AI 비활성 시 수동 등록, 이메일 알림 설정 회귀가 통과했다. 실사용 이탈률, 모델 추론 시간 및 지출은 미측정이다.

## 재현

격리한 개발용 앱을 띄우고 브라우저 실행 환경의 `SMOKE_BASE_URL`과 `BROWSER_EXECUTABLE`을 설정한다. 앱에는 운영 키를 연결하지 않는다.

```text
node frontend/scripts/extraction-smoke.mjs
```

기준 커밋에서는 같은 테스트 파일만 복사한 뒤 `EXTRACTION_WAIT_BASELINE=1`을 설정하고 같은 명령을 실행한다. 아래는 두 실행의 실제 레이블과 결과다.

```jsonl
{"mode":"baseline","input":"text","action":"취소","availableWhilePending":false,"draftAfterRelease":true,"savedBeforeConfirmation":0}
{"mode":"baseline","input":"text","action":"직접 등록","availableWhilePending":false,"draftAfterRelease":true,"savedBeforeConfirmation":0}
{"mode":"baseline","input":"photo","action":"취소","availableWhilePending":false,"draftAfterRelease":true,"savedBeforeConfirmation":0}
{"mode":"baseline","input":"photo","action":"직접 등록","availableWhilePending":false,"draftAfterRelease":true,"savedBeforeConfirmation":0}
{"mode":"guarded","input":"text","action":"취소","availableWhilePending":true,"draftAfterRelease":false,"savedBeforeConfirmation":0}
{"mode":"guarded","input":"text","action":"직접 등록","availableWhilePending":true,"draftAfterRelease":false,"savedBeforeConfirmation":0}
{"mode":"guarded","input":"photo","action":"취소","availableWhilePending":true,"draftAfterRelease":false,"savedBeforeConfirmation":0}
{"mode":"guarded","input":"photo","action":"직접 등록","availableWhilePending":true,"draftAfterRelease":false,"savedBeforeConfirmation":0}
```
