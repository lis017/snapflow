# 파일럿 리서치 도우미

기능 개발·M, 2026-12-29 KST. 기준 `db29ef4`는 수동 표지가 붙은 노트를 로컬 규칙으로 분류했다. 설문·인터뷰를 구분하고 조사 질문에 맞는 승인 자료와 원문을 검토하기 위해 CLI에 선택적 구조화 입력을 추가했다.

## 실행과 검토

```sh
node scripts/pilot-research.mjs INPUT_JSON REPORT_JSON [PRIOR_REPORT_JSON]
node --test scripts/tests/pilot-research.test.mjs
```

- 기존 배열 입력은 `{ id, approved, text }`이며 `문제:`, `관찰:`, `요청:`으로 시작하는 행을 읽는다. 출력은 스키마 1을 유지한다.
- 스키마 2 객체는 `schema: 2`, `purpose`, `sources`, `notes` 필드를 받는다. 노트 ID는 `note-숫자`, 승인 여부는 `approved`, 입력 유형은 `survey` 또는 `interview`로 지정한다. 인터뷰에서는 `응답자:`, `참여자:`, `답변:` 행만 발췌한다. 인용의 `line`은 1부터, `start`와 `end`는 입력 문자열의 0부터 세는 UTF-16 위치로 끝을 제외한다. 발췌 행이 12개를 넘거나 대상 행이 180자를 넘으면 해당 노트를 보류한다. 노트당 1,600자, 실행당 최대 50개와 입력·이전 보고서 각각 2 MiB로 제한한다.
- 자료에는 `guide-숫자` 또는 `goal-숫자` ID, `approved`, 한 줄 `text`, `keywords`를 넣는다. 자료 본문에 포함된 키워드가 조사 목적과 참가자 인용에 모두 등장할 때 건별로 가이드와 목표를 각각 최대 두 개 선택한다. 가이드가 없으면 보류한다. 목표를 찾지 못하거나 하나의 인용이 여러 분류에 걸치면 검토 대기 사유를 기록한다. 키워드 방식은 동의어와 복합 맥락을 놓칠 수 있다.
- 로컬 보고서에서 원문·행·가이드를 대조한다. 검토 전에는 `review.status: pending`이다. 처리자가 검토 결과를 다시 실행에 제공하려면 노트의 `review`에 `decision` (`approved` 또는 `rejected`), `reason` (`confirmed`, `classification`, `relevance`, `evidence`), 보고서의 모든 노트·자료 인용을 담은 `evidence` 배열을 넣는다. 인용이 바뀌면 보류하고, 승인한 경우 처리자가 제공한 판정으로 기록한다. 분류 집계와 요약 문단은 탐색 후보이며 보고서의 검토 상태를 함께 확인한다.
- 종료 코드 0은 분석 보류가 없는 실행이다. 검토 대기 결과도 포함될 수 있다. 코드 2는 보류가 있는 로컬 보고서 저장, 1은 입력·저장 실패다. 이전 보고서를 지정한 재시도는 같은 스키마의 보류 ID 집합만 허용한다. 보고서는 지정한 새 파일에 저장하며 원문 인용이 포함되므로 승인된 로컬 위치에 보관한다. 처리 전 사람이 익명화하고, 이메일·휴대전화·URL 탐지는 보조 수단으로 사용한다.

## 작업 관측

기본 실행은 네트워크를 사용하지 않는다. 운영자 승인 뒤 `PILOT_RESEARCH_TRACE=enabled`와 `PILOT_RESEARCH_TRACE_ORIGIN`, `PILOT_RESEARCH_TRACE_PROJECT`, `PILOT_RESEARCH_TRACE_SECRET`을 설정할 때만 공식 Langfuse Cloud 리전으로 OTLP HTTP/JSON을 보낸다. `loopback-fixture` 모드는 로컬 모의 서버용이다. 요청 경로는 `/api/public/otel/v1/traces`이며 Bearer 인증, 프로젝트 ID, 수집 버전 4 헤더를 사용한다. 리디렉션을 거부하고 요청을 1초로 제한한다. [Langfuse OpenTelemetry](https://langfuse.com/integrations/native/opentelemetry)

단계 스팬과 루트는 같은 trace ID를 공유한다. 익명 작업 ID, 단계명·시간·상태, 건수, 재시도에 한해 이전 작업 ID를 내보낸다. 분석 결과를 먼저 저장한 뒤 관측 요청을 시도한다. 콘솔은 익명 작업·노트 ID 및 상태를 출력한다.

## 확인 범위

실제 CLI에서 합성 설문 복수 분류, CRLF 인터뷰 행과 원문 위치, 미승인·무관 자료 제외, 목표 부재, 인용 위조, 승인·거절 및 보류 건만 재시도를 확인했다. 루프백 HTTP로 미설정, 인증 오류, 시간 초과, 부분 거절과 로컬 보고서 보존을 확인했다. 실제 사용성, 리서처 정확도, 외부 모델·Langfuse 수집과 파일럿 운영 적용은 미확인이다.
