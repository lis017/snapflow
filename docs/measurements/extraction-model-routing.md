# 체험단 추출의 모델 라우팅

## 사진의 첫 분석과 재분석

첫 사진 분석은 `OPENAI_EXTRACTION_PHOTO_ECONOMY_MODEL`(기본 GPT-6 Luna)을 한 번 호출한다. 결과 확인 화면에서 **사진 재분석**을 누르면 처음 전송한 이미지와 작성일로 기존 `OPENAI_MODEL`(기본 GPT-5.4 mini)을 한 번 호출한다. 가린 사진은 가려진 바이트를 다시 보내며, 재분석 오류 시 편집 중인 초안을 유지한다. 첫 분석이 일시적으로 실패했을 때의 기존 재시도는 기본 사진 모델을 다시 호출한다.

모델 호출 및 입력·캐시 입력·출력 토큰은 `photo_economy`와 `photo_quality` tier에서 따로 확인할 수 있다. 합성 공급자 응답과 브라우저에서 호출 분기와 초안 변경을 검증한다. 실제 사진 인식 품질, 사용량, 청구액은 측정하지 않았다. 아래의 사진 직행 설명과 수치는 당시 텍스트 라우팅 실험의 기준이다.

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

## 정형 텍스트의 공급자 호출 생략

기존 라우팅은 모든 초안에 공급자 호출이 필요했다. 이름과 명시적 상태가 있는 한 줄 제목에 역할이 붙은 ISO 날짜가 1~3개만 따라오면, 서버가 원문에서 값과 근거를 읽어 기존 초안 검증기에 넘긴다. 검증 결과가 원문에서 읽은 값과 모두 일치하면 초안을 반환한다. 제목에 숫자나 특수문자가 있거나 날짜 행에 값이 없거나 모호하면 기존 모델 경로를 사용한다. 사진과 일반 공지도 같은 경로를 사용한다.

기존 모델의 단가를 낮추면 호출 수가 그대로이거나 폴백 때 늘어난다. 결과를 캐시에 보관하는 방식은 같은 입력이 반복되어야 효과가 나고 원문 취급 범위가 넓어진다. 정형 입력만 검증해 서버에서 처리하면 입력이나 초안을 따로 저장할 필요가 없다.

Windows·JDK 21에서 공개 `main`의 `fa9c5c1`과 같은 합성 16건을 모의 Responses API로 비교했다. 표의 호출 수는 HTTP 요청과 공급자 쿼터 예약 건수에서 확인했다.

| 항목 | 단일 mini | 정형 처리 + mini | Luna 우선 | 정형 처리 + Luna 우선 |
| --- | ---: | ---: | ---: | ---: |
| 검증된 초안 | 16/16 | 16/16 | 16/16 | 16/16 |
| 서버에서 초안 생성 | 0 | 9 | 0 | 9 |
| mini 요청 | 16 | 7 | 10 | 7 |
| Luna 요청 | 0 | 0 | 9 | 0 |
| 전체 공급자 요청 | 16 | 7 | 19 | 7 |

정형 9건은 필드값과 원문 근거를 대조했다. 서버 계약 테스트에서는 공유 합성 초안과 실제 HTTP 응답이 일치하고 공급자 슬롯 예약이 0건임을 확인한다. 브라우저에서도 이 응답을 재생해 필드와 근거 표시, 확인 전 저장 0건, 확인 후 저장 1건을 확인한다. 표본은 경로별 합성 사례이며 실제 정형 입력 비중, 지연, 청구액은 미측정이다.

```sh
cd backend
./mvnw -B --no-transfer-progress -Dtest=ModelRoutingReplayTests,ExtractionContractTests,DateRoleReplayTests,PairedRoutingEvaluationTests test
```

`OPENAI_EXTRACTION_STRUCTURED_TEXT`는 기본 `true`다. `false`로 바꾸면 이전 모델 경로를 사용한다. API 키 설정과 기존 분석 가용성 조회는 유지된다. Prometheus의 `snapflow_extraction_structured_text_total`은 서버에서 반환한 정형 초안 수를 집계한다. 모델별 공급자 요청은 기존 카운터에서 확인한다. [합성 입력별 전후 재생 로그](evidence/structured-text-routing.log)
## 실제 모델 평가에서 개별 실패를 기록하는 방식

2026-12-23 KST, 검증 하네스 개선 M. 기준 `8c04829`의 실제 모델 비교는 정답 불일치는 모았지만 제품 추출 경계의 HTTP 상태 예외가 전파되면 나머지 공급자 요청과 두 모드 요약이 모두 생략됐다. 같은 합성 입력 세 건과 모의 HTTP에서 첫 기준군 요청의 공급자 503이 제품 상태 502가 되는 경로를 확인했다.

| 동일한 합성 비교 배치 | 기존 | 변경 |
| --- | --- | --- |
| 기준군 입력 시도 | 1/3 | 3/3 |
| 라우팅군 입력 시도 | 0/3 | 3/3 |
| 출력한 모드 요약 | 0/2 | 2/2 |
| 적합성 판정 | 상태 예외로 조기 종료 | 전체 결과를 보고한 뒤 실패 |

- `MODEL_ROUTE_LIVE_CASE`는 고정 fixture ID, 제품 경계 상태, 경과 ms와 달라진 필드의 유형만 기록한다. 응답을 얻지 못한 502 또는 제공사 거절에 해당하는 422는 `unscored`로 남긴다. 502만으로 공급자 상태나 오류 원인을 확정할 수 없다.
- 평가 가능한 초안은 정답과 비교해 누락(`MISSING`), 값 오류(`WRONG`), 기대하지 않은 값(`UNEXPECTED`)을 구분한다. `MODEL_ROUTE_LIVE_SUMMARY`의 정확한 초안 수에는 전체 입력을 분모로 사용한다. 두 모드 모두 정확해야 성공이다. 설정·예상 밖 예외는 즉시 실패한다.
- 지연은 기존 폴백, 로컬 검증과 실패를 포함한 입력별 종단 경과다. p50과 p95는 관측 표본에서의 nearest-rank 값이다. `MODEL_ROUTE_LIVE_USAGE`는 모델 구분별 관측 토큰과 사용량 미수집 호출 건수를 보여준다. 미수집 호출의 청구액은 계산하지 않는다.
- 기존 13개 입력과 두 모드를 유지했으며 추가 재시도는 없다. 실제 모델 API를 사용하지 않고 MockRestServiceServer로 기준군 첫 요청 실패, 필드 오류와 라우팅군 거절을 재현했다. 실제 모델 정확도, 비용, 지연은 미측정이다.

```sh
cd backend
./mvnw -B --no-transfer-progress -Dtest=PairedRoutingEvaluationTests,ModelRoutingReplayTests,ExtractionContractTests,DraftDatesTests,DateRoleReplayTests test
```
