# 복합 일정 검색 검증

기능·M · 착수 2026-12-28 KST · Issue #68

[Google AI Mode 공개 기술 설명](https://blog.google/company-news/inside-google/googlers/how-google-ai-visual-search-works/)의 질의 분기 방식을 계정 일정 검색에 적용했다. 기존 목록의 순차 탐색, 계정 내 복합 검색과 외부 검색 도입을 비교했다. 기존 SQL의 계정 범위를 유지하면서 검색 계획만 나누면 사용자가 등록한 날짜·상태를 조회할 수 있다.

화면에서 `POST /api/campaigns/search`를 호출한다. 기본값은 이름 검색이다. `app.campaign.search.planner-enabled=true`를 명시하고 기존 추출 공급자 설정이 있을 때, 검색 문장만 모델에 전달해 최대 4개 조건을 만든다. 모델은 ID·SQL·변경 권한을 받지 않는다. 계획은 필드·날짜 범위·조건 수를 검사하고, 모델 응답 실패와 포화는 기본 이름 검색으로 전환한다. 검색 요청 본문과 원문은 자체 로그에 출력하지 않는다.

사용자 계정이 포함된 SQL만 실행한다. DB 조회 4개와 대기열 16개, 조회당 최대 26행과 HTTP 응답 최대 25건을 둔다. JDBC 제한 시간 2초, 검색 분기의 종단 제한은 3초다. 각 분기의 SQL에서 전체 조건의 일치 수를 계산해 상한 적용 전에 정렬한다. 합친 결과는 일치 수와 ID 내림차순으로 반환한다. 단일 조건 신규 52건보다 이전에 등록된 복합 일치 항목이 상단에 남는지 검증했다. 일부 분기 실패는 남은 결과와 함께 표시하고 전체 실패는 재시도할 수 있게 한다. 프로세스 수가 늘면 한도도 프로세스별로 늘어난다. 공유 합성 fixture로 공급자 정상과 503 실패, 브라우저의 계획 검색과 부분 실패를 재생했다. 공급자 외부 실호출 0회다.

| 관찰 항목 | 기준 `2d029a8` | 구현 후보 |
| --- | --- | --- |
| 기존 Spring HTTP 계정 격리·페이지 커서 | 2/2 | 2/2 |
| 새로운 HTTP 검색과 분기 성공·실패·입력 경계 | 검색 경로 없음 | 관련 집중 테스트 총 7/7(기존 2 포함) |
| 모바일 Chromium 합성 응답 | 검색 UI 없음 | 전체 실패 후 재시도, 부분 결과, 일정 열기까지 저장·삭제 0. 명시 저장 1건 뒤 기존 검색 결과 0 |

재현은 `backend`에서 `.\mvnw.cmd "-Dtest=CampaignSearchTests,SchedulerApplicationTests#searchesOnlyOwnedCampaignsAndDeduplicatesOverlappingFilters+savesDatesAndStatusAndIsolatesEachUsersCampaigns+campaignPagesStayInAccountAndSkipNewRowsAfterTheCursor" test`를 실행한다. `frontend`의 Vite preview를 루프백으로 열고 `SMOKE_BASE_URL`과 `BROWSER_EXECUTABLE`을 지정한 뒤 `node scripts/campaign-search-acceptance.mjs`를 실행한다. 별도 테스트 DB에서 리뷰 마감일 범위의 양 끝을 포함하고, 방문일만 일치하거나 상태·계정·이름이 다른 행을 제외했는지 확인한다. 모델 실호출·운영 지연·실사용 성공률은 미측정이다.
