# 체험단 공지 조건 비교 검증

2026-12-28 시작. 기능 개발 M. 기준 커밋 2d029a8에서 기존 POST /api/campaigns/extract 합성 HTTP 계약 1/1 통과. 여러 공지의 조건을 나란히 확인하는 진입점은 없었다.

## 선택과 수용 기준

사용자가 입력한 공지 2~4건에서 명시된 본인 부담금, 신청 마감일, 참여 조건을 비교한다. 값 옆에 실제 인용문과 문자 위치를 반환한다. 날짜에 명시된 시각은 보존한다. 값이 없거나 명시된 값끼리 다르거나 일부 값에 해석할 수 없는 형식이 섞이면 사용자 확인이 필요함을 표시한다. POST /api/campaigns/offer-comparison은 로그인과 기존 CSRF 정책을 적용하고 비교문과 결과를 저장하지 않는다. JSON 본문 64 KiB, 공지당 2,400자, 동시 비교 4건을 제한한다. 응답은 캐시하지 않는다. 포화 시 서버는 재시도 헤더를 반환하고 클라이언트는 기존 입력을 유지하고 재시도한다.

Amazon Rufus 운영 글에서 출처에 근거한 결과와 추론 용량을 명시적으로 다루는 방식을 참고했다. 초기 비교에는 형식이 명시된 한국어 텍스트를 적용해 확인과 재현을 쉽게 했다. Amazon 제품의 추론 모델과 Trainium·vLLM 배포는 이번 후보에서 검증하지 않았다. https://aws.amazon.com/blogs/machine-learning/how-amazon-scaled-rufus-by-building-multi-node-inference-using-aws-trainium-chips-and-vllm/

## 재현 및 결과

- Java 21 / Spring Boot, H2, 합성 공지. SchedulerApplicationTests의 공지 비교 HTTP 케이스(과다 본문 413, 후행 JSON 400, 비어 있는 유니코드 공백 조건, 동일한 날짜의 서로 다른 마감 시각, 일부 마감일 해석 실패 포함)와 기존 추출 계약을 함께 실행했다(2/2).
- 후보의 모바일 Chromium 재생에서 429 1회, 재시도 성공 1회, 비용 충돌 표시, 입력 변경 후 기존 결과 삭제, 일정 쓰기 0건을 확인했다. 빌드 뒤 frontend에서 루프백 Vite preview, SMOKE_BASE_URL 및 BROWSER_EXECUTABLE을 지정해 node scripts/offer-comparison-acceptance.mjs로 재현한다.
- 실제 동시 부하 상태와 추론 비용·지연은 미측정. 429 응답 재시도는 공급자를 호출하지 않는 브라우저 fixture로 재현했다.
