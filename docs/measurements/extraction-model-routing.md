# 체험단 추출의 모델 라우팅

## 선택과 검증 기준

같은 구조화 응답을 받을 때까지 모든 입력에 GPT-5.4 mini를 사용했다. 이미지, 모호한 날짜, 여러 문장이 섞인 공지는 기존 모델로 바로 보낸다. 캠페인 이름과 상태가 명시되고 날짜가 역할별 ISO 형식으로 주어진 짧은 텍스트만 GPT-6 Luna를 먼저 호출한다. GPT-5 nano는 종료됐고 GPT-5.4 nano도 종료가 예고됐다. Luna는 Responses API 구조화 출력을 지원하고 표준 토큰 단가가 기존 mini보다 낮다. [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) · [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) · [지원 종료 일정](https://developers.openai.com/api/docs/deprecations)

서버에서 기존 유효성 검증을 실행하고, 이름·상태·날짜 세 개의 역할과 누락 여부를 원문에서 확인한 값과 비교한다. 결과가 다르거나 구조가 잘못됐거나 출력 한도에 걸렸을 때만 mini로 한 번 전환한다. 공급자 HTTP 오류, 거절, 콘텐츠 필터 응답은 재호출하지 않는다. 정형 공지를 규칙으로 바로 변환하는 대안은 공급자 호출을 없앨 수 있다. 이번에는 기존 AI 초안 응답과 사용자 확인 흐름을 보존하면서 모델 비용을 비교할 수 있도록 두 모델을 사용했다.

## 전후 비교

유형·난이도는 개발·M. 2026-12-23 KST에 착수했다. 기준 커밋 `000e804`의 격리 worktree에서 16건을 먼저 재생했다. 개선군은 같은 Windows·JDK 21, 같은 입력과 정답에서 모델별 모의 Responses 응답으로 경로를 확인했다. 실제 제품 Java 코드를 실행했으며, 모의 응답은 모델이 생성한 결과가 아니다.

| 항목 | 단일 mini | Luna 우선 라우팅 |
| --- | ---: | ---: |
| 정답과 일치한 초안 | 16/16 | 16/16 |
| mini 요청 수 | 16 | 10 |
| Luna 요청 수 | 0 | 9 |
| 전체 요청 수 | 16 | 19 |
| 예시 조건 예상 API 비용 | $0.030000 | $0.020775 |

개선군에서 6건은 Luna만 호출했고 7건은 mini로 직행했다. 나머지 3건은 날짜 누락·역할 교환·비정상 응답을 감지해 mini로 전환했다. 별도 테스트에서 이미지의 mini 직행, HTTP 429와 거절·콘텐츠 필터의 추가 호출 방지, 출력 한도 초과의 전환, 사용량 집계를 검증했다.

예시는 요청마다 미캐시 입력 1,000토큰·출력 250토큰으로 통일하고 위 실측 요청 수에 표준 요율을 적용했다. 기존 mini는 입력 $0.75·출력 $4.50, Luna는 입력 $0.10·출력 $0.50이며 단위는 100만 토큰이다. 같은 토큰량 가정에서 **30.75% 낮은 추정치**이며, 실제 모델의 토큰량·품질·청구액·지연은 미측정이다. 이 가정에서 Luna로 보낸 요청의 mini 전환율이 88%를 넘으면 비용상 이점이 사라진다. 실제 배포 결정에는 대상 입력 분포와 두 모델의 사용량이 필요하다. [OpenAI 표준 가격](https://developers.openai.com/api/docs/pricing)

## 재현과 운영

```sh
cd backend
./mvnw -B --no-transfer-progress -Dtest=ModelRoutingReplayTests,ExtractionContractTests,DraftDatesTests test
```

라우팅은 기본 비활성이다. `OPENAI_EXTRACTION_ECONOMY_MODEL=gpt-6-luna`로 해당 환경에서만 사용할 수 있다. Prometheus에서 공급자 요청 수, 입력·캐시 입력·출력 사용량, 사용량 누락 횟수와 전환 이유를 확인할 수 있다. 수집 태그에는 유한한 모델 구분과 전환 이유만 넣었다.

별도 승인과 테스트용 API 자격 증명이 준비되면 `-Dtest=OpenAiLiveEvaluation#routingComparison -Drouting.live=true`로 13개 합성 입력의 실제 모델 응답과 사용량을 비교할 수 있다. 정상적인 응답 캐시가 있으면 요율이 달라질 수 있으므로 실사용 비용은 제공사 사용량·청구 내역과 맞춰야 한다.

[동일 입력별 경로와 비용 가정](evidence/extraction-model-routing.jsonl)
