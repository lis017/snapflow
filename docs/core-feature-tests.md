# SnapFlow 핵심 기능 필수 테스트

기능 구현 전에 아래 표에서 영향을 받는 사용자 흐름과 바뀌는 결과를 고른다.
PR에는 앱 또는 HTTP 진입점, 정상 결과, 해당하는 실패·경계·복구 조건과 재현 명령을 남긴다.
새 핵심 흐름은 대표 정상 사례와 사용자 피해를 막는 실패·경계·복구 사례를 검증에 등록한다.
저장·권한·외부 발송을 바꾸면 응답 이후의 저장 상태, 타 계정 접근 또는 중복 부작용까지 확인한다.

| 기능과 진입점 | 필수 확인 | 실행 근거 |
| --- | --- | --- |
| 일정 등록·수정 / 등록 폼과 일정 API | 입력 값이 해당 계정에 저장됨, 오래된 편집 거부, 등록 재시도 중복 방지, 감사 저장 실패 시 변경 롤백 | `SchedulerApplicationTests`와 모바일 등록·세션 브라우저 검수 |
| 계정·권한 / 로그인, 로그아웃, 카카오 연결 | 정상 연결 후 기존 일정 접근, 다른 로그인 상태로 연결 거부, CSRF 확인, 로그아웃·비밀번호 변경·계정 삭제 후 세션 차단 | `SchedulerApplicationTests`, `PilotAccountTests`, `KakaoPilotLoginTests`, 로그인 설정 실패 후 재시도 브라우저 검수 |
| 커뮤니티 요청사항 / 커뮤니티 탭과 요청 API | 작성 후 재조회, 계정·운영자·확인된 파일럿 출처 구분, 미인증·CSRF·빈 입력 거절, 작성자 식별자 제외, 계정 삭제 시 글 삭제 | `CommunityRequestsTests` |
| AI 추출 / 텍스트·사진 분석 요청 | 초안 응답, 기준 없는 상대 날짜 공란, 모델 거절 시 직접 등록, 사용량 초과 시 제공자 미호출 | `ExtractionContractTests`와 기존 등록 브라우저 fixture |
| 기기 날짜 초안 / AI로 등록 → 기기에서 분석 | 화면 준비 후 오프라인 입력부터 초안까지 요청 0건, 모호·취소·충돌 날짜 기권, 사용자가 확인한 값 1건 저장·재조회, 직접 등록으로 전환 | `device-dates-acceptance.mjs`, `evaluate-device-dates.mjs`와 기존 사진·텍스트 분석 재생 |
| 개인 AI 블로그 초안 / 체험단 카드 → 블로그 초안 만들기 | 서버 생성 비활성에서도 요청문 복사, 권한 실패 시 직접 복사, 생성 POST 미발생, 일정 불변 | 브라우저 워크스페이스의 `blog-draft-acceptance.mjs --personal-only` |
| 이메일 알림 / 일정 저장과 예약 발송 | 날짜별 하루 전 알림, 429 재시도 후 동일 발송 키, 만료된 실행 권한 복구, 수신 거부·재동의 시 중복 방지 | `ReminderLifecycleTests`와 기존 MySQL·브로커 검수 |
| 통계 / 월별 통계 API | 서울 월 경계, 날짜 미확정 제외, 과부하 요청 거절 후 다음 요청 정상, DB 오류 후 처리 슬롯 반환 | `SchedulerApplicationTests`, `CampaignStatisticsAdmissionTests` |
| 목록·검색·일정 추천 / 목록과 검색 화면, 월간 일정 | 계정 격리와 페이지 경계, 검색 전체·일부 실패 및 재시도, 명시적 저장, 추천 실패 중에도 일정 유지, 서울 날짜 전환 후 갱신 | 서버 검색·추천 테스트와 Chromium 검색·추천 fixture |

`node scripts/verify.mjs`는 Maven을 깨끗한 상태에서 실행한 뒤
[`CoreTestEvidence.java`](../scripts/ci/CoreTestEvidence.java)에 등록된 필수 메서드의 Surefire 증거를 확인한다.
결과 파일이나 메서드가 빠지거나, 하나라도 건너뛰거나 실패하면 명령이 실패한다.
필수 사례를 이름 변경 또는 대체할 때는 실제 사용자 결과를 보존하고 동일 PR에서 목록을 갱신한다.
`backend`와 `frontend` 인자는 개발 중 빠른 검증에 사용한다.

[`Verify` workflow](../.github/workflows/verify.yml)는 기존 문서 전용 예외를 제외한 후보에서 이 검사를 수행한다.
Chromium 단계는 준비된 앱에 접속해 기존 로그인·목록 검사와 검색·추천의 정상·실패·복구를 실행한다.
등록 변경의 별도 검수는 기존 경로 판정에 따른다. 모델·메일·카카오는 합성 응답으로 계약을 확인한다.

제품 결과가 바뀌는 버그 수정은 가능하면 동일 검증을 기준 커밋과 수정 후보에서 실행해 실패와 복구를 확인한다.
하네스는 등록된 검사와 CI 종료 상태를 확인한다. 새 기능의 위험과 선택한 검증이 사용자 결과를 충분히 관찰하는지는 PR에서 검토한다.

### 운영 표본이 적을 때 자동 검증

[합성 검증 워크플로](../.github/workflows/synthetic-verification.yml)는 매일과 수동 실행에서
합성 공지 PNG를 실제 사진 업로드 진입점에 제출하고, H2와 합성 제공자 응답으로 날짜 확인,
저장·재조회, 예약 발송과 취소를 검증한다. 통계는 한 요청이 처리 슬롯을 점유한 동안 8건을
동시에 요청해 과부하 거절과 슬롯 회복을 확인한다. 두 봇의 수정·차단·승인 조건은 합성
응답으로 재생한다. 실제 계정, 모델 API, 메일 전송 또는 운영 트래픽은 사용하지 않는다.

실행 결과는 후보 SHA와 검사별 결과를 GitHub Actions 요약에 남긴다. 결과가 없거나
선택된 테스트가 실패·건너뛰면 검증 실패다. 합성 결과는 운영 PR의 분모와 분자에 넣지 않는다.
사용자 입력이 부족한 기능 검증은 우선 이 경로처럼 재현 가능한 합성 표본을 만들고, 규모·비용
또는 실제 데이터가 필요한 검증은 기존 권한과 측정 범위를 확인한다.

로컬에서는 아래 순서로 실행한다. Windows에서는 첫 명령의 `sh backend/mvnw`를
`.\backend\mvnw.cmd`로 바꾼다.

```sh
sh backend/mvnw -f backend/pom.xml -B --no-transfer-progress clean test '-Dtest=ExtractionContractTests,MvpVisitAcceptanceTests,CampaignStatisticsAdmissionTests'
java scripts/ci/CoreTestEvidence.java backend/target/surefire-reports --synthetic-rehearsal
node --test scripts/tests/review-loop.test.mjs
```

### MVP 요구사항과 자동 검증

아래 표는 [MVP 도메인 정책](../MVP-설계.md#도메인-정책)에 해당하는 검증과 그 실행 경계를 연결한다.

| MVP 영역과 정책 | 확인 조건 | 검증 경계와 위치 |
| --- | --- | --- |
| 자동 등록 · 등록 확정 · 날짜 해석 | 기준일이 없는 캡처의 방문일 공란과 인용 근거, 추출 직후 캠페인·예약 0건, 사용자 입력 후 저장 | `MvpVisitAcceptanceTests`의 Spring MockMvc와 H2. `ExtractionContractTests`는 별도 컨트롤러 계약으로 텍스트·이미지의 제공자 전송, 기준일이 없는 리뷰일 공란과 제공자 거절 응답을 검증한다. |
| 상태 관리 · 상태 등록과 정정 | 상태·날짜 저장, 오래된 편집 거부, 방문 완료 후 해당 예약 취소 | `SchedulerApplicationTests`와 `MvpVisitAcceptanceTests`의 Spring MockMvc와 H2 |
| 일정·알림 · 예약과 취소 | 확정일 상세·월간 일정 반영, 방문 하루 전 09:00 KST 예약 1건, 반복 폴링의 발송 1회, 방문 완료 시 발송 0회. 기존 테스트의 방문·리뷰 예약 변경·재시도 | `MvpVisitAcceptanceTests`와 `ReminderLifecycleTests`의 Spring MockMvc, H2, 제어 시각과 합성 메일 경계 |
| 통계·사용자 | 본인 데이터 격리, 로그인·CSRF·로그아웃·계정 삭제, 서울 월 경계와 날짜 미확정 제외 | `SchedulerApplicationTests`의 Spring MockMvc와 H2 |

대표 흐름만 재현하려면 저장소 루트에서 `sh backend/mvnw -f backend/pom.xml -Dtest=MvpVisitAcceptanceTests test`를 실행한다. Windows에서는 `.\backend\mvnw.cmd -f backend/pom.xml -Dtest=MvpVisitAcceptanceTests test`를 실행한다. 캡처와 모델 응답을 각각 합성하며, 서버가 모호한 날짜를 폐기하는지 검증한다. 모델 이미지 인식 품질, 브라우저 화면, 실제 이메일 도착은 이 대표 테스트의 검증 범위 밖이다.
