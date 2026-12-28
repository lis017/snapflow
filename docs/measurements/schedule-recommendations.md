# 일정 우선순위 추천 기준선과 수용 검증

기능·M · 착수 2026-12-28 KST · 기준 커밋 `2d029a8`

[Netflix AI Discover의 공개 설계](https://netflixtechblog.com/engineering-ai-discover-e244944cdc38)에서 실제 제공 가능한 후보를 기존 데이터와 규칙으로 제한하고 사용자가 테마를 바꾸는 구성을 참고했다. SnapFlow에서는 로그인한 계정의 확정 날짜와 업무 상태를 기준으로 이번 주 사용자가 먼저 볼 일정을 고른다. 월간 목록과 분리해 추천 실패가 기존 일정 조회를 막지 않게 했다.

Asia/Seoul 날짜로 오늘부터 7일을 조회한다. 리뷰는 선정·방문 상태, 방문은 선정 상태, 재지원은 리뷰 완료 상태이며 날짜가 채워진 일정만 사용한다. 같은 날짜는 리뷰 마감·방문·재지원 순과 ID로 결정한다. 데이터베이스에서 테마마다 최대 6건을 조회하고 HTTP 결과도 6건으로 제한한다. 화면 설명은 날짜와 남은 일수에서 계산하며 외부 모델을 호출하지 않는다.

기준 커밋의 기존 계정 일정 검증 1건이 통과했다. 후보에서 해당 회귀와 추천 HTTP의 연말·상태·계정·테마 검증을 함께 실행한다. 모바일 Chromium에서는 첫 추천 요청 실패 뒤 월간 일정 유지, 재시도 성공, 테마 변경 및 빈 결과 상태를 합성 응답으로 재생했다. 사용자 만족도와 운영 지연은 미측정이다.

```powershell
cd backend
.\mvnw.cmd "-Dtest=CampaignRecommendationsTests,SchedulerApplicationTests#savesDatesAndStatusAndIsolatesEachUsersCampaigns" test
```

프런트엔드는 Vite preview를 루프백으로 열고 `SMOKE_BASE_URL`과 `BROWSER_EXECUTABLE`로 `node scripts/schedule-recommendations-acceptance.mjs`를 실행한다.

서버가 서울 자정까지 남은 시간을 응답에 포함한다. 기기 시계가 앞선 모바일 합성 환경에서 서버 기준 갱신 직후 기간이 다음 날로 바뀌는지 확인한다.
