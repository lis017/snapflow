# Jenkins 스테이징 배포

Jenkins Pipeline은 신뢰하는 브랜치의 변경을 감지하고 SnapFlow 공통 검증, Docker 이미지 빌드, 스테이징 배포를 순서대로 실행한다. 스테이징은 Docker Desktop의 MySQL과 `http://127.0.0.1:18089/`를 사용한다. 브라우저 확인에는 같은 PC를 사용한다.

## 초기 설정

1. Windows Jenkins LTS에 Pipeline, Git, Credentials Binding, JUnit 플러그인을 설치한다. Jenkins는 로컬 접속으로 제한한다. Windows 빌드 노드에 `snapflow-staging-windows` 레이블을 주고 같은 실행 계정의 PATH에 Java 21, Node.js 24 및 npm, Git, Linux 컨테이너 모드의 Docker Compose를 둔다. 이 노드와 Docker 엔진을 쓰는 Job에는 신뢰하는 저장소와 코드만 연결한다.
2. Secret text 자격 증명 `snapflow-staging-db-password`를 등록한다. 임의 생성한 스테이징 전용 값으로 초기화하며 DB 볼륨이 유지되는 동안 같은 값을 사용한다.
3. Pipeline Job의 Definition을 **Pipeline script from SCM**으로 설정한다. SCM은 **Git**, 저장소 URL은 SnapFlow 원격, Branch Specifier는 `*/main`, Script Path는 `Jenkinsfile`이다. 같은 Docker 엔진에 이 스테이징 Job을 하나만 연결한다.
4. 첫 실행을 한 번 시작해 Poll SCM을 등록한다. 이후 Jenkins가 약 2분 간격으로 변경을 확인한다. Jenkins와 Docker가 실행 중일 때 새 커밋을 처리한다. 변경을 기다리지 않고 재배포할 때는 같은 Job의 **Build Now**를 사용한다.

[Jenkins Pipeline 설정](https://www.jenkins.io/doc/book/pipeline/syntax/) · [Jenkins 자격 증명](https://www.jenkins.io/doc/book/security/credentials/)

## 배포와 회복

- Checkout의 전체 SHA로 빌드한 이미지에 같은 SHA를 태그와 OCI revision 라벨로 기록한다. 배포 스크립트는 컨테이너의 이미지 ID가 빌드한 ID와 같은지 확인한다.
- JUnit 보고서는 Jenkins에 남는다. 테스트 실패나 불안정 상태에서는 이미지 빌드와 배포 단계가 건너뛴다. Jenkins는 한 Job의 재배포를 순서대로 처리한다.
- 스테이징 컨테이너가 뜨면 기존 스모크를 재사용해 홈페이지·매니페스트·JS 파일·비로그인 API와 배포 SHA를 확인한다. 준비 시간에는 상한이 있고 스모크 실패 시 직전 이미지 ID를 복구해 같은 검사를 다시 돌린다. 직전 이미지가 없는 첫 배포 실패는 앱을 중지한다. 복구한 경우에도 해당 Jenkins 실행은 실패로 남는다.
- 스테이징 DB는 앱과 별도 볼륨을 쓴다. 앱 복구 시 스키마는 현재 상태를 유지하므로 스키마가 호환되는 이미지에 이 절차를 적용한다. 운영에서 호환성을 깨는 변경에는 별도 마이그레이션과 복구 계획이 필요하다.
- 로컬 스테이징은 단일 앱 컨테이너이므로 교체하는 동안 잠시 접속이 끊길 수 있다. DB 외부 포트는 열지 않으며 실제 알림 발송용 자격 증명은 사용하지 않는다.

```powershell
node scripts/verify.mjs
node scripts/staging-release.mjs check http://127.0.0.1:18089/ FULL_GIT_SHA
```

## 기술면접에서 설명할 구분

PG 경험에서는 중복·재시도·취소 같은 결제 장애를 자동 실행하고 주문과 원장을 함께 검증했다. 기존 CI에도 결제 Saga 통합 테스트가 연결되어 있다. Jenkins에서 추가하는 경험은 테스트 결과를 배포의 통과 조건으로 사용하는 것이다. 커밋을 감지한 뒤 같은 후보를 검증하고, 새 컨테이너가 올라오면 HTTP 요청으로 실제 응답을 확인한다. [결제 Saga 자동 회귀 테스트 검증](../../docs/measurements/payment-regression.md)

CI는 변경을 받을 때 통합 오류를 발견하는 과정이다. 지속적 전달은 검증한 변경을 배포할 수 있도록 준비하고, 지속적 배포는 지정 환경까지 자동으로 반영한다. 이 구성에서는 스테이징에 지속적 배포를 적용한다. 운영이라면 테스트와 승인 외에도 저장소의 이미지 digest, DB 호환성, 실패율·지연 모니터링을 연결해 승격과 복구를 판단할 수 있다.

