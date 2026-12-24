# SnapFlow 자동 회귀 검증

| 항목 | 기록 |
| --- | --- |
| 출처 | 기능을 추가할 때 자동 회귀 검증이 실행되는 과정을 경험하고 싶다는 직접 요청 |
| 유형·난이도 | 테스트 자동화 개선 · M |
| 실행 방식 | Codex |
| 착수 | 2026-12-24 11:23 KST |
| 공개 저장소 기준 커밋 | `235a7f95b4c2030e0037933648e56bedbd01fd77` |
| 범위 | 격리된 Chromium 세션 수용 테스트, 기존 Verify 단계, PR 기록 양식 |

## 기능 추가 시 테스트 고르기

가능한 가장 작은 범위에서 실패를 재현한다. 제품 진입점을 가로지르는 대표 경로는 브라우저에서 확인한다. [Google의 E2E 테스트 범위 가이드](https://testing.googleblog.com/2015/04/just-say-no-to-more-end-to-end-tests.html)

| 바뀐 동작 | 테스트와 예 |
| --- | --- |
| 계산이나 검증 규칙 | JUnit 단위 테스트로 정상값과 경계값을 확인한다. 예를 들어 추출된 날짜의 역할을 고르는 규칙을 검증한다. |
| API, DB, 메시지 브로커 | Spring Boot 통합 테스트에서 HTTP 응답과 저장 상태를 확인한다. MySQL 격리·인덱스나 Kafka·RabbitMQ 동작이 중요하면 기존 Testcontainers 검증을 활용한다. |
| 서비스 사이 메시지 형식 | 기존 공유 fixture와 생산자·소비자 계약 테스트로 호환성을 확인한다. 예를 들어 알림 처리 결과를 검색 소비자가 읽을 수 있는지 확인한다. |
| 화면과 서버가 연결되는 핵심 흐름 | Playwright에서 역할·레이블을 이용해 사용자 동작을 재현하고 화면과 실제 API 결과를 확인한다. [Playwright 권장 사항](https://playwright.dev/docs/best-practices) |
| 배포한 앱의 기본 가용성 | 기존 배포 스모크에서 준비 상태와 공개 접근을 확인한다. [배포 스모크 워크플로](../../.github/workflows/deployment-smoke.yml) |

1. 수정 전에 사용자가 어떤 결과를 받아야 하는지 적고, 결함 수정이면 같은 조건에서 먼저 실패를 재현한다.
2. 변경 중에는 `node scripts/verify.mjs backend` 또는 `node scripts/verify.mjs frontend`와 해당 수용 테스트를 실행한다. PR에는 변경으로 보호하는 동작과 재현 명령을 적는다.
3. GitHub Actions의 Verify는 PR과 푸시에서 실행된다. 영향 분석에서 등록과 공유 코드 검증이 선택되면 같은 후보에서 공통 빌드, MySQL 등록 수용, 격리 Chromium 스모크를 실행한다. 로컬에서 같은 공통 검증과 MySQL 수용은 `node scripts/verify.mjs --registration-review`로 재현할 수 있다. 브라우저 실행 파일을 `BROWSER_EXECUTABLE`에 설정하고 작업 트리를 깨끗하게 유지한다.
4. 브라우저 단계가 실패하면 CI 산출물 `browser-workspace-diagnostics`의 `result.json`에서 최초 실패 단계와 조건을 확인한다. 화면 캡처, 접근성 트리, 합성 서버 로그를 함께 확인할 수 있다. [GitHub Actions 산출물](https://docs.github.com/en/actions/concepts/workflows-and-actions/workflow-artifacts)

## 이번 수용 기준과 결함 재현

기존 모바일 스모크는 합성 계정 가입과 등록, 멱등성, 수정, 월간 일정까지 확인했다. 이 실행기에 로그아웃과 재로그인을 이어 붙였다. UI는 로그인 화면으로 전환되더라도 서버 세션이 계속 살아 있으면 실패해야 한다. 정상 후보에서는 서버 세션 확인이 HTTP 401이어야 하고, 새로고침 뒤에도 로그인 화면이 유지되어야 한다. 같은 계정으로 다시 로그인하면 편집한 날짜의 일정이 한 건 보여야 한다.

Playwright 1.66.0, Windows, Node.js 24.22.3, JDK 21, 390×844 Chrome 159, 실행별 H2 인메모리 DB와 합성 계정을 사용했다. 최초 정상 기준선은 의존성 설치를 제외하고 패키지·기동을 포함해 36.38초였다. 결함 검출 비교의 표본은 조건별 1회다.

| 실행 | 기존 검사 | 보강한 검사 |
| --- | --- | --- |
| 정상 앱 | 종료 0, 등록 5/5 | 종료 0, 등록 5/5, 로그아웃 후 401 및 새로고침, 다시 로그인 후 수정한 일정 1건 |
| 로그아웃 서버 호출을 임시로 생략 | 종료 0, 등록 5/5 | 종료 1, 등록 5/5 뒤 `phase: logout`에서 실패, HTTP 200 관측·401 기대 |

`node frontend/scripts/browser-workspace.mjs smoke`가 실행 명령이다. 합성 결함은 별도 작업 트리에서 `Dashboard.tsx`의 로그아웃 POST 한 줄만 잠시 생략하고 같은 명령을 실행해 재현했다. 비교 뒤 원본 바이트를 복구했다. 실패 기록의 재현 가능한 핵심은 `BROWSER_WORKSPACE_RESULT`의 `status: failed`, `phase: logout`과 `200 !== 401`이다.

같은 결함의 검출 여부를 비교했다. 표본으로 실행 시간 개선율이나 테스트 불안정률을 계산할 수 없다. 실서비스, 외부 인증 제공자, 추가 브라우저 엔진은 이번 확인 범위 밖이다.
