# 사진 업로드 전 AI 분석 가능 여부 확인

결함·S. 2026-12-23 16:51 KST 착수. 기준 커밋은 `b1b334e`이다. 파일럿의 AI 설정이 비활성 상태이거나 계정 할당량을 이미 쓴 경우에도, 사용자가 파일을 고르면 추출 경로로 사진을 전송한 뒤에야 직접 등록을 안내했다. [사진 등록 요청](https://github.com/lis017/snapflow/issues/22)의 파일럿 검증 과정에서 확인했다.

AI 등록 화면에 들어갈 때 세션으로 인증된 계정의 분석 가능 상태를 조회한다. 서버는 AI 연동 설정과 계정별 현재 UTC일 한도를 읽고 응답에 `Cache-Control: no-store`를 지정한다. 조회 요청은 사용량을 차감하거나 외부 공급자를 호출하지 않는다. 결과를 확인하는 중에도 직접 등록이나 취소를 고를 수 있다. 조회 오류가 나면 재시도를 제공한다.

화면에서만 설정을 숨기는 대안은 배포별 설정과 계정 사용량을 반영할 수 없었다. 모든 사용자에게 로그인과 동시에 조회하는 대안은 AI 등록을 열지 않는 세션에도 요청을 추가한다. 조회를 AI 등록 화면에 한정해 사용할 때만 작은 상태 요청을 하고, 이후 설정이나 한도가 바뀌는 경우에는 추출 POST의 검사를 적용한다.

## 같은 브라우저에서 비교

Windows·390px Chromium, JDK 21, 격리 MySQL 8.4.13의 합성 PNG로 비교했다. 실제 공급자 요청은 없었다. 브라우저에서 상태별 503/429와 가능 여부 응답을 재생했다. 기존 화면에서는 동일한 합성 사진을 선택했고, 변경 화면에서는 해당 상태가 표시되면 직접 등록으로 전환했다.

| 두 상태 · AI 비활성, 계정 한도 소진 | 기준 | 변경 |
| --- | ---: | ---: |
| 브라우저의 추출 POST | 2 | 0 |
| 해당 POST의 합성 multipart 본문 | 582바이트 | 0바이트 |
| 직접 등록 화면 진입 | 2/2 | 2/2 |
| 사용자 확인 전 일정 저장 | 0 | 0 |

후보에서는 두 상태에 각 한 번의 상태 조회가 발생했다. 정상 분석과 초안 저장, 조회 실패 후 재확인, 늦은 429/503, 실제 키 미설정 상태의 직접 등록 안내도 확인했다. 이 측정은 합성 사진의 업로드 건수와 본문 크기에 한정된다. 운영 데이터량과 응답 시간은 미측정이다.

## 재현

격리한 개발용 앱의 `SMOKE_BASE_URL`, `BROWSER_EXECUTABLE`을 설정하고 `node frontend/scripts/extraction-smoke.mjs`를 실행한다. 모의 상태 조회의 `disabled`와 `quota_exhausted`에서 파일 입력이 없고 직접 등록이 열리는지 점검한다. 기준 커밋에서는 같은 파일을 선택한 다음 추출 요청을 503 또는 429로 응답하고, `route.request().postDataBuffer()`의 크기를 센다.

```jsonl
{"mode":"baseline","state":"disabled","statusReads":0,"posts":1,"multipartBytes":291,"saved":0}
{"mode":"baseline","state":"quota_exhausted","statusReads":0,"posts":1,"multipartBytes":291,"saved":0}
{"mode":"guarded","state":"disabled","statusReads":1,"posts":0,"multipartBytes":0,"saved":0}
{"mode":"guarded","state":"quota_exhausted","statusReads":1,"posts":0,"multipartBytes":0,"saved":0}
```
