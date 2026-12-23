# 스크린샷을 표로 옮기는 모델과 검수 비교

합성 스크린샷의 날짜·금액·주문 번호를 보이는 그대로 읽고, 빈칸과 가려진 셀을 구분하는 로컬 CLI를 만들었다. 변환에 들어가는 지시와 별도 검수 호출이 셀 정확도 및 토큰에 주는 영향을 같은 이미지에서 확인했다.

## 조건과 수용 기준

- AI 기능·M. 착수 2026-12-23 10:40 KST, 통합 기준 커밋 `ba4ecbf`. Windows, Node.js 24.22.3, Codex CLI 0.179.0, ChatGPT 로그인. GPT-6.2-Sol과 GPT-6.3-Astra의 추론 설정은 모두 medium이었다.
- 일반 일정, 원화와 주문번호, 좁은 날짜 열, 가려진 마감 셀의 합성 이미지 4종을 각각 2회 실행했다. 기본 결과가 정답에 가까워 축소해 가독성을 떨어뜨린 합성 이미지 2종을 탐색 표본으로 추가하고 같은 횟수로 실행했다. 정답은 렌더링 원본에서 확정하고 호출 작업 디렉터리에 두지 않았다.
- 행·열과 헤더의 좌표별 문자열을 그대로 비교했다. 빈 문자열과 null, 마이너스, 앞자리 0, 날짜 구분 문자, 통화 표기와 중복 행을 구별했다. 잘못 추가하거나 빠트린 셀이 하나라도 있으면 표 전체는 실패다.
- 모델별 기본 지시는 동일하다. Sol에 변환 정책을 붙인 뒤, 별도 검수 조건은 그 초안과 원본 이미지를 새 Sol 세션에 보내 수정하게 했다. 검수 조건의 비용은 초안과 검수의 합이다. 정답은 모델과 검수에 제공하지 않았다. 호출 순서는 입력 및 회차에 따라 교대했다. 예비 실행 1회는 집계에서 제외했다.
- 목표는 고성능 기준과 같은 셀·표 일치를 달성하면서 총 토큰과 캐시 제외 입력·출력을 줄일 수 있는 구성인지 판단하는 것이다. 캐시 제외 입력+출력은 별도 비교 지표다. 실제 청구 금액과 운영 데이터 품질은 미측정이다.

## 실행

```powershell
node scripts/screenshot-table.mjs IMAGE.png
node scripts/screenshot-table.mjs IMAGE.png --review
node --test scripts/tests/screenshot-table.test.mjs

# 인증된 Codex 사용량을 소비한다. 결과 경로에는 새 파일을 지정한다.
node scripts/benchmarks/screenshot-table/run.mjs scripts/benchmarks/screenshot-table/fixtures comparison.jsonl 2
node scripts/benchmarks/screenshot-table/summarize.mjs comparison.jsonl
```

CLI는 구조가 맞는 결과만 Markdown으로 출력하고 가려진 셀을 `〔판독 불가〕`로 표시한다. 검수를 요청한 경우 검수 결과가 유효하지 않으면 종료 코드 1을 돌려준다. 기본 사용법과 검수 옵션은 합성 영수증과 가려진 일정으로 각각 실제 호출을 확인했다. CLI는 셸과 웹 검색을 끈다. 비교 실행에서는 이미지와 지시를 주고, 도구를 실행한 응답은 유효 결과에서 제외한다.
