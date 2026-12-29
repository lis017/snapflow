# AI 업무·일정 자동화

SnapFlow는 체험단 안내 문자나 사진에서 일정 초안을 만들고, 사용자가 확정한 일정과 알림을 관리하는 Java 21·Spring Boot·MySQL·React 프로젝트다.

등록 화면의 반복 검증은 `node scripts/verify-registration.mjs fast`, 최종 확인은 `node scripts/verify-registration.mjs final`을 사용한다. [속도 비교 및 수용 보고서](docs/measurements/fast-acceptance.md)

[MVP 설계](MVP-설계.md) · [1단계 측정](docs/measurements/mvp-step-1.md) · [AI 등록과 Harness 측정](docs/measurements/mvp-step-2.md) · [이메일 알림과 비교 실측](docs/measurements/mvp-step-3.md).

[AI-Native 이력서·포트폴리오 문안](docs/portfolio-ai-native.md) · [통계 기능 전후 실측 및 Git 재현](docs/measurements/stats-benchmark.md).

## 대표 사례와 재현

| 사례 | 결정과 확인 결과 | 재현 |
| --- | --- | --- |
| 일정 변경과 알림 발송 | 외부 메일 호출을 DB 트랜잭션과 분리했다. 같은 MySQL 8.4 합성 시나리오에서 발송 응답을 보류해도 일정 완료가 먼저 끝난 횟수가 0/3→3/3이었다. | [트랜잭션 경계와 재현](docs/measurements/reminder-provider-transaction.md) |
| 모바일 목록 조회 | 기본 화면을 커서 API에 연결했다. 390px Chromium과 합성 이력 240건에서 최초 JSON 본문은 30,756→6,478B였다. 다음 페이지 실패 후 재시도로 240건을 중복 없이 확인했다. | [커서·브라우저 실측](docs/measurements/campaign-pagination-load.md) |
| AI 코드 검수 | Spring 트랜잭션 팀 규칙을 적용했다. 합성 PR 후보 17개 중 차단 대상 탐지는 0/9→9/9, 나머지 8개에서 오차단은 0건이었다. | [판정·제한된 수정과 재검증](docs/measurements/two-pass-pr-review.md) |
| 로컬 추출 모델 평가 | Qwen3-0.6B CPU 평가에서 스키마 속성 순서를 고정했다. 별도 JVM 두 번의 합성 텍스트 13건에서 입력·스키마·응답 지문이 일치했다. 완전 일치 0/13으로 채택을 보류했다. | [실모델 검증과 순서 통제](docs/measurements/local-model-extraction.md) |

위 수치는 각 문서에 적힌 합성·격리 환경의 관찰값이다. 운영 트래픽, 실사용 응답과 외부 공급자 청구액은 이 비교의 측정 범위에 포함되지 않는다.

## 로컬 실행

JDK 21과 Node.js 24·npm이 필요하다. MySQL 8에서 `ai_work_scheduler` DB와 해당 DB에 접근할 계정을 준비한다. Docker를 사용하면 `DB_PASSWORD`를 환경 변수로 설정하고 저장소 루트에서 `docker compose up -d db`로 시작할 수 있다.

서버 프로세스에도 `DB_PASSWORD`를 전달한다. `DB_URL` 기본값은 `jdbc:mysql://localhost:3306/ai_work_scheduler`, `DB_USERNAME` 기본값은 `scheduler`다. Flyway가 최초 실행 시 스키마를 적용한다.

```powershell
cd backend
.\mvnw.cmd spring-boot:run
```

macOS·Linux의 서버 명령은 `sh ./mvnw spring-boot:run`이다. 별도 터미널에서 프런트엔드를 실행한 뒤 Vite가 표시하는 로컬 주소(기본 http://localhost:5173)를 연다.

```sh
cd frontend
npm ci
npm run dev
```

브라우저에서 계정을 만든 뒤 체험단을 등록하고 월간 일정을 확인할 수 있다. Vite는 `/api`를 로컬 Spring Boot 서버로 전달한다. 빌드한 정적 파일을 서버와 같은 출처에서 확인하려면 백엔드 실행 시 `--spring.web.resources.static-locations=file:../frontend/dist/`를 전달하고 http://localhost:8080 을 연다. HTTPS 환경에서는 `SESSION_COOKIE_SECURE=true`를 사용한다.

## 워크트리별 미리보기

Docker Desktop(또는 로컬 Docker Engine과 Compose v2), Node.js 24, Edge·Chrome·Chromium이 필요하다. 각 Herdr 창에서 해당 워크트리를 띄우거나, 미리보기 스크립트가 있는 체크아웃에서 같은 저장소의 워크트리 경로를 전달한다. 지정한 워크트리의 현재 파일을 빌드하므로 커밋 전 변경도 확인할 수 있다.

```sh
node scripts/worktree-preview.mjs up "../candidate-a"
node scripts/worktree-preview.mjs up "../candidate-b"
node scripts/worktree-preview.mjs open "../candidate-a"
node scripts/worktree-preview.mjs open "../candidate-b"
node scripts/worktree-preview.mjs status "../candidate-a"
node scripts/worktree-preview.mjs logs "../candidate-a"
node scripts/worktree-preview.mjs down "../candidate-a"
```

- 경로를 생략하면 현재 워크트리를 사용한다. `up`은 앱과 Prometheus가 준비되면 URL을 출력한다. `open`은 후보 전용 Chromium 프로필로 창을 열어 쿠키, 로컬 저장소, 서비스 워커를 분리한다. 브라우저 경로를 직접 지정하려면 `SNAPFLOW_PREVIEW_BROWSER`를 설정한다.
- 후보마다 앱·메트릭은 서로 다른 루프백 포트를 사용하며, MySQL은 후보 내부 네트워크와 전용 볼륨을 사용한다. `logs`는 그 후보의 Spring 로그를 표시한다. `status`에 표시되는 Prometheus URL에서 `preview` 태그로 수집 대상을 식별한다.
- 각 창에서 합성 계정을 만들고 같은 입력을 저장해 화면과 결과를 비교할 수 있다. 미리보기 컨테이너에는 운영 연동 환경 변수를 넘기지 않으며 알림 발송은 꺼져 있다. 이전 워크트리도 현재 Dockerfile의 정적 앱 제공과 Prometheus 계약을 지원하면 실행할 수 있다.
- `down`은 지정한 후보의 컨테이너와 네트워크를 내린다. DB 볼륨과 브라우저 프로필은 다음 실행에 재사용된다. 새 후보를 별도 데이터로 검수하려면 다른 워크트리 경로를 사용한다. 재시작 때 포트가 바뀔 수 있으므로 `open`으로 새 주소를 연다. 같은 후보의 변경을 다시 확인하려면 `up`을 실행한다. 여러 후보를 계속 띄우면 후보 수만큼 앱과 DB에 로컬 자원이 든다. 등록 흐름을 자동으로 재현하는 명령은 [브라우저 스모크 절차](docs/measurements/local-browser-workspace.md)에 있다.

## 검증과 작업 기록

AI나 개발자가 UI를 확인할 때는 [격리 브라우저 작업 환경](docs/measurements/local-browser-workspace.md)의 `serve`로 로컬 앱을 열고 `smoke`로 합성 계정 가입과 모바일 등록을 재현할 수 있다.

기능별 자동 테스트를 고르는 기준과 PR에서 실행되는 순서는 [자동 회귀 검증](docs/measurements/continuous-testing.md)에서 확인할 수 있다.

저장소 루트에서 실행한다. 로컬과 GitHub Actions의 공통 명령은 인자 없는 첫 번째 명령이다. 기본 통합 테스트는 H2 인메모리 DB를 사용한다.

```sh
node scripts/verify.mjs
node scripts/verify.mjs backend
node scripts/verify.mjs frontend
```

변경 중에는 필요한 영역을 먼저 실행한다. `frontend` 모드는 이미 설치된 의존성을 사용하며, 잠금 파일 변경 후에는 `npm ci`를 다시 실행한다. 병합 전에는 전체 명령을 실행한다. 단계별 실행시간이 출력된다.

착수 시 [측정 양식](docs/measurements/task-template.md)에 수용 기준, 작업 범위, 유형과 난이도를 기록한다. 검증 결과와 측정값은 작업 기록에 남긴다.

README와 공개 포트폴리오 문서의 내용 수정은 [문서 전용 Verify의 범위와 재현](docs/measurements/public-docs-verification.md)에서 확인할 수 있다.

## 공개 스테이징

[Kubernetes 배포, 자동 스모크 테스트와 롤백 검증](deploy/kubernetes/README.md)

## AI 등록

서버에 `OPENAI_API_KEY`를 설정하면 문자 또는 PNG·JPEG 스크린샷을 분석할 수 있다. `OPENAI_MODEL`을 지정하지 않으면 `gpt-5.4-mini-2026-03-17`을 사용한다. 키 없이도 직접 등록은 가능하다.

텍스트를 편집하거나 스크린샷에서 민감한 영역을 가린 뒤 분석을 요청한다. 원본은 앱에 저장하지 않는다. 모델 응답은 근거와 함께 초안에 표시되며, 사용자가 확인한 값만 저장한다. API 요청은 `store: false`로 보낸다. 외부 제공사의 보관 정책은 프로젝트에 적용된 설정을 확인한다. [OpenAI 데이터 제어](https://developers.openai.com/api/docs/guides/your-data)

## AI 등록 검증

- 공통 검증은 [추출 사례와 응답 fixture](backend/src/test/resources/extraction)를 사용한다. API 키와 외부 호출 없이 요청 형식, 날짜 규칙, 거부·실패 경로를 반복 확인할 수 있다.
- 브라우저 검증은 임시 로컬 DB를 연결하고 OpenAI 키 없이 서버를 띄운 상태에서 실행한다. 서버가 앱을 제공하는 로컬 주소를 `SMOKE_BASE_URL`, 설치된 Chrome 또는 Chromium 실행 파일의 절대 경로를 `BROWSER_EXECUTABLE`에 설정한 뒤 `frontend`에서 `npm run smoke:extraction`을 실행한다. 합성 계정을 만들고 초안·저장·중복 확인·가림·수동 전환을 검증한다.
- API 키를 설정한 환경에서는 `backend`에서 `mvnw.cmd -Dtest=OpenAiLiveEvaluation test`(Windows) 또는 `sh ./mvnw -Dtest=OpenAiLiveEvaluation test`(macOS·Linux)로 합성 문자 한 건을 실호출한다. 비용이 발생할 수 있으므로 공통 검증에는 포함하지 않는다.


### 체험단 블로그 초안

서버에 `BLOG_DRAFT_ENABLED=true`와 기존 `OPENAI_API_KEY`를 모두 설정하면 내 체험단 카드에서 블로그 초안을 만들 수 있다. 기본값은 비활성이다. 제목과 본문은 화면에서 검토·편집·복사한다. 예시는 화면을 사용하는 동안 다른 카드에서 재사용할 수 있다. 생성과 재시도는 일정 추출과 같은 계정별 일일 공급자 호출 한도를 사용한다. 예시·메모와 일정의 이름·상태·방문 예정일을 Responses에 `store: false`로 전달한다.

합성 HTTP 검증은 `BlogDraftFlowTests`에서 실행한다. 모바일까지 확인하려면 프런트엔드를 빌드하고 `BROWSER_EXECUTABLE`에 Chrome 경로를 설정한 뒤 백엔드에서 `mvnw.cmd "-Dtest=BlogDraftFlowTests" "-Dsnapflow.blogDraft.browser=true" test`를 실행한다. 테스트는 루프백 서버, 인메모리 DB 및 합성 Responses를 사용한다.

## 이메일 알림

월간 일정의 **이메일 알림**에서 계정 이메일 수신을 켠다. 방문·리뷰는 하루 전, 재지원은 당일 09:00(서울 시간)에 예약한다. 날짜가 바뀌거나 지워지면 기존 예약이 취소된다. 방문·리뷰 완료 시 각 알림이 취소되며 재지원은 별도로 유지된다.

파일럿 발송에는 검증한 도메인의 발신 주소(`REMINDER_FROM`), Resend API 키(`RESEND_API_KEY`), 수신에 동의한 계정 주소의 쉼표 목록(`REMINDER_ALLOWED_RECIPIENTS`)을 서버 환경에 설정한다. 기본 스케줄러는 매분 확인하며 `REMINDER_SCHEDULER_ENABLED=false`로 중지할 수 있다.

첫 예약 시각의 12시간 이내에만 발송한다. 일시 실패 시 1분·5분·30분 간격으로 재시도한다. 발송 성공은 제공사의 이메일 요청 수락을 뜻한다. 본문에는 예약 시점의 체험단 이름을 사용한다. [Resend 발송 API](https://resend.com/docs/api-reference/emails/send-email) · [중복 방지 키](https://resend.com/docs/dashboard/emails/idempotency-keys)

기본 검증에서 `ReminderLifecycleTests`는 알림 유형별 등록→예약 변경→완료 취소→재시도→발송 경로를 재생한다. 브라우저 스모크는 월간 일정의 수신 설정이 새로고침 뒤에도 유지되는지 확인한다.

## 알림 운영 실험

[Kafka·RabbitMQ 장애 복구, Prometheus·Grafana 계측과 운영 진단, Helm 자동 롤백 재현](deploy/operations/README.md)

[Kafka 파티션 분산·컨슈머 장애 복구](docs/measurements/kafka-partition-recovery.md) · [독립 검색 서비스·트래픽 전환 운영 실험](docs/measurements/operations-depth.md)

## 통계·계정·모바일 설치

- 기본 통계는 서울 시간 기준 월 등록 건수와 현재 상태별 건수를 표시한다. 등록 시각 기록을 도입하기 전에 생성된 항목은 등록월 미기록으로 표시한다.
- 계정 관리에서 비밀번호 변경, 이메일 수신 설정, 계정 삭제를 할 수 있다. 비밀번호가 바뀌거나 계정이 삭제되면 기존 세션은 다음 API 요청에서 해제된다. 계정 삭제는 해당 캠페인과 예약도 삭제한다.
- HTTPS 또는 로컬 루프백에서 빌드한 웹 앱을 열면 지원 브라우저의 설치 메뉴를 사용할 수 있다. 오프라인에는 정적 안내 화면만 제공한다. [PWA 설치 조건](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)
