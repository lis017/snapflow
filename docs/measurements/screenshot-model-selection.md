# 체험단 사진 모델 비교와 기능별 설정

사진 추출, 텍스트 추출, 일정 검색 계획, 웹 근거 검색 계획과 답변의 모델을 각각 설정할 수 있다. 설정을 생략하거나 비우면 기존 모델을 상속한다.

| 기능 | 환경변수 | 상속 |
| --- | --- | --- |
| 체험단 공지 텍스트 추출 | `OPENAI_EXTRACTION_TEXT_MODEL` | `OPENAI_MODEL` |
| 체험단 공지 사진 추출 | `OPENAI_EXTRACTION_IMAGE_MODEL` | `OPENAI_MODEL` |
| 일정 검색 계획 | `OPENAI_CAMPAIGN_SEARCH_PLANNER_MODEL` | `OPENAI_MODEL` |
| 웹 근거 검색 계획 | `SEARCH_ANSWER_GEMINI_PLAN_MODEL` | `SEARCH_ANSWER_GEMINI_MODEL` |
| 웹 근거 답변 | `SEARCH_ANSWER_GEMINI_ANSWER_MODEL` | `SEARCH_ANSWER_GEMINI_MODEL` |

추출 모델에는 Responses API와 구조화된 출력이 필요하며 사진 모델에는 이미지 입력도 필요하다. 일정 검색 플래너는 JSON 객체를 반환하는 Responses API 모델을 사용한다. 두 Gemini 모델은 JSON 출력과 사진 입력을 지원해야 한다. 정형 공지는 서버에서 공급자 호출 없이 구조화한다. 사진 요청은 지정된 모델을 한 번 호출한다. 다시 시도하면 동일한 모델을 한 번 호출한다. 텍스트의 선택적 economy 설정 및 서버의 초안 검증과 사용자 확정 절차는 기존대로 동작한다. 별도 블로그 초안 경로는 해당 기능의 기존 모델 설정을 따른다.

## 재현

작업 기록은 기능·M, 2026-12-28 KST, 기준 커밋 `cdc6162`다. 640×360 PNG 세 장을 합성해 선명한 일정 공지, 연도·기준일과 상태가 불명확한 공지, 흐린 공지를 만들었다. 이름·상태·방문·리뷰·재신청의 정답과 공란은 `ScreenshotModelEvaluationTests`의 `LABELS`에 고정했다. 두 모델은 이미지, 기준일, 프롬프트, 스키마, 고화질 옵션과 출력 상한 900을 공유한다. 기본 추론 노력은 모델별 기본값을 사용한다. 정답 라벨은 서버 검증을 거친 필드값을 평가한다. 모델이 인용한 근거와 이미지의 일치 여부는 별도로 채점하지 않는다.

```powershell
cd backend
.\mvnw.cmd '-Dtest=ScreenshotModelEvaluationTests,ExtractionContractTests,CampaignSearchTests,SearchAnswerProvidersTests' test
```

모의 공급자로 같은 이미지와 API 페이로드, 필드별 오답, 누락, 잘못 채운 값, 일시 실패와 나머지 사례 진행을 검증한다. 실측은 승인된 테스트 프로젝트의 API 키와 남은 월 한도를 확인한 뒤 아래 메서드만 지정한다. 현재 공급자 Standard 요금과 이미지 처리 규칙을 확인해 선불 승인 금액을 검토한다. 실행당 고정 이미지 3장 × 모델 2개로 6회 요청하며, 별도 호출 재시도는 없다. 요청당 가정한 입력 16,000과 출력 상한 900 기준 사전 비용 추정은 $0.0555다. $0.50은 이번 평가의 지출 승인 상한이며 입력 토큰이나 청구의 공급자 강제 한도는 아니다.

```powershell
.\mvnw.cmd '-Dtest=OpenAiLiveEvaluation#screenshotComparison' '-Dscreenshots.live=true' '-Dscreenshots.budgetConfirmed=true' test
```

`SCREENSHOT_CASE`에 모델별 정답 차이, 응답 상태, 호출 수, 경과, 입력·캐시·출력 토큰과 비용 추정 범위가 나온다. 캐시는 입력 토큰에 포함된다. 사용량이 없거나 공급자가 캐시 내역을 반환하지 않으면 해당 항목은 미측정이다. Luna의 캐시 쓰기 수량이 없으므로 캐시를 읽지 않은 입력에 일반 입력과 캐시 쓰기 단가를 각각 적용해 비용 범위를 계산한다. 실제 청구액은 별도 확인 대상이다. 비교에서는 토큰 감소와 단가 효과를 독립적으로 표시한다. 두 모델 모두 전체 라벨에 부합하고 사용량이 빠짐없이 기록됐을 때만 변경을 검토한다. 승인된 실측 키가 없는 이번 구현에서는 GPT-5.4 mini와 GPT-6 Luna의 실제 품질·토큰·지연·청구액을 확인하지 못해 기존 운영 기본값을 유지했다.

[GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) · [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) · [이미지 입력 단가 계산](https://developers.openai.com/api/docs/guides/images-vision)
