# 웹·이미지 검색 질문

기준 3652bf2의 예약 일정 검색은 계정 내 데이터에서 복합 조건을 조회한다. [Google의 시각 검색 기술 설명](https://blog.google/company-news/inside-google/googlers/how-google-ai-visual-search-works/)의 질의 분해와 병렬 검색을 별도 읽기 전용 화면에 적용했다.

Gemini REST API에서 질문과 선택한 이미지로 검색어를 정리하고, Brave Search API의 web/search 및 images/search에서 찾은 결과와 선택한 사진을 Gemini에 넘겨 검색 근거가 사진의 대상과 관련 있는지 판단하도록 한다. 형식이 잘못되었거나 전화번호 등 정해진 식별자 패턴을 포함한 분기가 있으면 계획 전체를 중단한다. 검색 요청 일부가 실패하면 조회한 출처로 응답한다. 서버가 조회한 결과에 번호를 달고 번호가 맞지 않는 문단을 제거한다. 이미지 링크는 클릭할 때만 연다. 번호 검증은 출처가 검색 결과에 있었음을 보장한다. 인용문의 의미가 답변을 실제 뒷받침하는지는 별도 품질 평가가 필요하다.

기본 비활성 설정이다. SEARCH_ANSWER_GEMINI_KEY, SEARCH_ANSWER_GEMINI_MODEL, SEARCH_ANSWER_BRAVE_KEY와 양수 SEARCH_ANSWER_HOURLY_LIMIT를 운영 비밀 저장소로 제공한다. 한도는 인스턴스별이고 UTC 시간 단위다. 동시 요청 2개, 검색 최대 4건, 계획과 합성 모델 호출 최대 각 1건이다. 사진은 최대 2MB이고 기존 서버 검증·재인코딩을 거친다. Brave에는 검색어가 전달되며 애플리케이션은 입력·응답을 저장하지 않는다. Google Lens의 시각 역검색은 연결 범위에 포함되지 않았다.

검증은 SearchAnswerTests와 CampaignSearchTests, frontend 타입 검사와 빌드, frontend/scripts/search-answer-acceptance.mjs의 합성 모바일 재생에서 수행한다. 실 API 호출과 추론 품질·비용은 미측정이다.
