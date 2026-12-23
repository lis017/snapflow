# 합성 데이터로 실행하는 브라우저 작업 환경

| 항목 | 기록 |
| --- | --- |
| 유형·난이도 | 개발 환경 개선 · M |
| 착수 | 2026-12-23 09:43 KST |
| 기준 커밋 | `0e16647b4b9f038fad494cb780ad951dffde7d48` |
| 범위 | 로컬 브라우저 실행기와 별도 개발용 빌드, 재현 절차 |

## 문제와 기준선

기존 등록 수용 테스트는 독립 MySQL을 준비한 뒤에 실행된다. Windows, Node.js 24, JDK 21, Chromium, 설치된 프런트엔드 의존성 조건에서 `DB_URL`을 비우고 `node frontend/scripts/stats-acceptance.mjs --registration`을 실행했다. 두 실행 모두 격리 MySQL 설정을 요구하며 브라우저가 열리기 전에 종료했다.

## 수용 기준

- 동일 환경에서 DB 설정과 외부 서비스 키 없이 실제 앱을 루프백 임시 포트로 열고, 390px Chromium에서 계정 가입과 기존 모바일 등록 시나리오를 완료한다.
- 두 실행의 포트와 저장 상태를 분리한다. 종료 후 해당 포트가 닫힌다.
- UI 수용 실패 시 프로세스가 실패를 반환하고 로컬 실행기에서 처음 실패한 단계와 화면·서버 로그를 확인할 수 있다.
- 일반 백엔드 패키지와 공통 테스트를 검증하고, MySQL 수용 검증의 진입점을 유지한다.

## 공개 사례에서 가져온 방식

- OpenAI는 각 Git worktree에서 앱을 따로 실행하고 에이전트가 브라우저의 DOM과 화면을 확인할 수 있게 했다. SnapFlow에도 worktree에서 직접 실행할 수 있는 진입점과 진단 경로를 둔다. [Harness Engineering](https://openai.com/index/harness-engineering/)
- Anthropic은 장시간 작업의 각 세션에서 앱을 실제 브라우저로 점검하고 다음 작업에 필요한 증거를 남겼다. SnapFlow의 스모크는 로그인 화면에서 시작해 합성 계정의 등록과 월간 일정까지 확인하고, 실패한 화면과 로그를 저장한다. [Effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)
- Stripe Minions는 격리 환경 안에서 자동화된 검사와 AI의 구현·수정을 연결했다. SnapFlow는 같은 수용 검사를 로컬 명령과 기존 GitHub Actions에서 실행한다. [Minions Part 2](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2)

## 사용 방법

JDK 21, Node.js 24, npm이 필요하다. Windows에서는 실제 JDK의 `JAVA_HOME`을 설정한다. 먼저 해당 worktree에서 `npm ci --prefix frontend`로 의존성을 설치한다.

```sh
node frontend/scripts/browser-workspace.mjs serve
node frontend/scripts/browser-workspace.mjs smoke
```

- `serve`의 `BROWSER_WORKSPACE_URL`을 브라우저로 열어 합성 계정을 만들고 화면을 확인한다. Ctrl+C로 종료한다. 자동화에서 자식 프로세스로 시작했다면 stdin을 닫아 종료할 수 있다. 같은 브라우저에서 앱을 여러 개 확인할 때에는 별도 브라우저 컨텍스트를 사용한다. 코드를 수정하면 명령을 다시 실행한다.
- `smoke`는 Chromium에서 390px 가입과 등록·중복 재전송·키 충돌·수정·월간 일정을 확인한 뒤 앱을 종료한다. 설치된 Chrome/Chromium을 사용하려면 `BROWSER_EXECUTABLE`에 실행 파일 경로를 설정한다. 생략하면 Playwright가 설치된 Chromium을 찾는다.
- 출력된 `BROWSER_WORKSPACE_ARTIFACTS` 디렉터리에서 `result.json`과 `server.log`를 확인한다. 브라우저에서 실패하면 스크린샷 `failure.png`와 접근성 트리 `failure.aria.txt`를 남긴다. 터미널의 마지막 `REGISTRATION_CHECK_START`가 진행 중이던 등록 기준이다. 산출물 경로는 Git에서 무시되는 `backend/target` 아래에 있다.
- 앱마다 운영 설정과 독립된 H2 인메모리 DB와 운영체제가 고른 루프백 포트를 쓴다. 외부 서비스 키를 JVM에 전달하지 않고 이메일 스케줄러와 프런트엔드 Sentry를 끈다. MySQL 고유 동작은 기존 등록 수용 검증에서 확인한다.

H2를 포함하는 Maven 프로필은 별도 개발용 JAR을 만든다. 기존 MySQL 러너를 재사용하면 개발용 DB 동작과 MySQL 최종 검증이 결합된다. 등록 수용 시나리오만 공유하고 런타임을 별도로 두면 양쪽의 목적을 유지할 수 있다.

## 검증 기록

Windows, JDK 21, Node.js 24, 390×844 Chromium에서 합성 계정으로 검증했다. 아래 수치는 로컬 동작 확인 횟수다. 작업 시간과 운영 환경 효과는 미측정이다.

| 관찰 | 기준 | 변경 후보 |
| --- | --- | --- |
| 준비된 MySQL 없이 브라우저 수용 테스트 실행 | 시작 전 설정 오류 2/2 | 계정 가입 및 기존 등록 5/5 통과 2/2 |
| 두 앱의 포트·DB 독립성 | 미측정 | 동시 실행 1쌍에서 서로 다른 포트, 같은 합성 이메일 각각 가입, 종료 뒤 두 포트 연결 불가 |
| UI 실패 증거와 복구 | 미측정 | 가입 버튼 레이블 변경 1회에서 종료 코드 1, 계정 단계와 실패 위치, 접근성 트리·화면·서버 로그 기록. 원복 뒤 정상 통과 |

동시 실행은 `serve`의 포트에 합성 이메일 `workspace@example.test`를 등록하고, 실행 중에 같은 이메일을 쓰는 `smoke`를 시작해 재현했다. 두 서버를 순서대로 내리고 각 포트가 닫히는지 확인했다. 실패 사례는 격리 작업 트리에서 가입 화면의 버튼 레이블을 임시로 바꾼 뒤 같은 `smoke`를 실행해 재현했다. 결함을 제거한 뒤 같은 명령으로 복구를 확인했다.

공통 검증 `node scripts/verify.mjs`에서 백엔드 테스트 50건과 프런트 타입 검사·빌드를 통과했다. 일반 릴리스 JAR의 의존성 목록에 H2가 포함되지 않는 것도 확인했다.
