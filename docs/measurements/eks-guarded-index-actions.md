# AWS EKS 인덱스 가드 실습 기록

2026-12-17에 AWS EKS 1.35와 MySQL 8.4.13을 구성하고 Flyway V6까지 적용한 상태에 합성 캠페인 10만 건을 적재했다. 기준 릴리스는 임시 공개 HTTPS에서 스모크 검사 4/4를 통과했다. `Deploy SnapFlow to EKS`를 같은 커밋에서 두 번 실행했다. [당시 로그와 Actions 단계 결과](evidence/eks-guarded-index-attempts.jsonl)

| 실행 | 확인한 마지막 결과 | 스키마 가드 / 후보 스모크 |
| --- | --- | --- |
| [50078699245](https://github.com/lis017/snapflow/actions/runs/50078699245) | IAM이 GitHub OIDC 주체를 거부 | 둘 다 건너뜀 |
| [50079585940](https://github.com/lis017/snapflow/actions/runs/50079585940) | 불변 주체 형식으로 IAM 신뢰 정책을 수정해 인증에 성공. 이미지 빌드 뒤 ECR 레이어 업로드가 연결 시간 초과로 종료 | 둘 다 건너뜀 |

12월 17일 두 실행은 스키마 검증 단계에 도달하지 못했다. 같은 마이그레이션 가드의 로컬 kind 결과는 [로컬 검증 기록](guarded-index-deployment.md)에 있다.

## ECR 업로드 실패 대응

이미지를 한 번 빌드하고 같은 태그로 최대 3번 푸시하도록 워크플로를 수정했다. 명령이 실패해도 변경 불가 태그가 ECR에 등록됐으면 그 다이제스트를 쓴다. 다이제스트가 끝까지 없으면 배포에 넘길 이미지가 설정되기 전에 단계를 실패시킨다.

로컬 Bash에서 AWS CLI, Docker, 대기 명령을 모의해 동일한 첫 번째 푸시 실패를 재현했다. 기존 단계는 푸시 1회에서 종료했고, 수정한 단계는 재빌드 없이 두 번째 푸시에서 성공했다. 응답 유실 시 태그 재조회, 지속 실패 시 3회에서 종료, 기존 태그 재사용도 확인했다. 후속 EKS 실행은 이전 업로드 장애를 피하기 위해 미리 올린 불변 이미지를 다이제스트로 가져왔다. ECR 푸시 재시도 자체는 로컬 모의 조건에서 검증했다. [모의 검증 로그](evidence/eks-ecr-push-retry-mock.jsonl)

## 12월 18일 AWS EKS 실측

새 단기 EKS 환경에서 같은 MySQL 버전과 합성 데이터 10만 건을 사용했다. 기존 V6는 그대로 두고 실습 전용 인덱스 2개를 한 `ALTER TABLE`로 적용했다. 두 조건 모두 같은 활성 읽기 트랜잭션으로 메타데이터 락을 잡았다.

- 첫 쌍의 [지속 락 실행](https://github.com/lis017/snapflow/actions/runs/50291041285)에서 MySQL 오류 1205가 3회 발생했다. 이벤트까지 각 1.115초, 1.007초, 1.007초였고, Job이 실패한 시점에 대상 인덱스는 0개였다. Deployment 세대와 기존 릴리스 SHA가 유지됐으며 별도 공개 HTTPS 검사도 4/4 통과했다.
- 첫 쌍의 [락 해제 실행](https://github.com/lis017/snapflow/actions/runs/50291697333)에서는 첫 DDL 타임아웃이 1.153초였고 두 번째 시도에서 1.358초에 두 인덱스를 적용해 롤아웃이 성공했다. Actions의 공개 검사는 매니페스트 요청 중 연결이 끊겨 실패했다. 스모크 검사에 전송 오류만 최대 두 번 재시도하도록 추가했다. 로컬에서 연결 종료는 재시도해 4/4를 통과했고, HTTP 404는 첫 검사에서 실패했다. [전송 오류 모의 로그](evidence/eks-https-smoke-network-mock.jsonl)

두 번째 쌍에서는 기준 릴리스와 대상 인덱스 0개를 복원한 뒤, 같은 앱 이미지 다이제스트로 두 조건을 반복했다.

| 조건 | 실제 MySQL 및 AWS EKS 결과 |
| --- | --- |
| [락 유지](https://github.com/lis017/snapflow/actions/runs/50292537886) | MySQL 오류 1205 3회. 각각 1.118초, 1.008초, 1.006초. 대상 인덱스 0개, Deployment 세대와 기존 릴리스 SHA 유지. 별도 공개 HTTPS 검사 4/4 통과 |
| [첫 타임아웃 후 락 해제](https://github.com/lis017/snapflow/actions/runs/50292985149) | 첫 오류 1205까지 1.151초. 테스트 락 해제 직전 인덱스 0개. 자동 재시도에서 1.391초에 인덱스 2개 적용. EKS 롤아웃과 Actions의 공개 HTTPS 검사 4/4 통과 |

두 번째 쌍에서도 새 릴리스의 매니페스트 요청 중 `UND_ERR_SOCKET`이 발생했다. 전송 오류 1회 재시도 뒤 같은 후보 SHA에서 공개 HTTPS 4/4를 통과했다. 검사 전체의 실측 시간은 재시도 대기를 포함해 8.70초였다.

DDL 시도별 시간은 가드의 시도 시작부터 스키마 확인을 마치고 이벤트를 기록할 때까지다. Job 준비, 재시도 사이 대기, 롤아웃과 HTTPS 검사 시간은 포함하지 않는다. 이번 실측은 격리된 단기 검증 환경에서 수집했다. [AWS 실행 로그](evidence/eks-guarded-index-actions.jsonl)

## EKS 재현

`snapflow-gate-lab-`로 시작하는 전용 EKS 클러스터의 `snapflow-gate` 네임스페이스에서 앱과 MySQL을 준비한다. [가드 설정](guarded-index-deployment.md)에 따라 GitHub `eks` 환경을 설정하고 `EKS_EXERCISE_ENABLED=true`를 추가한다. MySQL Pod의 `MYSQL_ROOT_PASSWORD`는 장애 주입용 관리자 접속에 사용한다. GitHub Actions는 별도의 제한된 DB 계정으로 동작한다.

`kubectl` 컨텍스트와 `gh` 인증을 확인하고, `main`의 후보 SHA와 새 저장 경로를 인자로 전달한다. 두 실행 모두 같은 활성 읽기 락을 사용한다. 첫 실행은 Job 실패까지 락을 유지한다. 두 번째 실행은 첫 MySQL 오류 1205 직후 테스트 연결을 끊어 가드가 재시도하는지 확인한다. 각 단계의 인덱스 개수, Deployment 세대·릴리스, Actions 결과와 아티팩트를 확인한다.

```sh
node scripts/verify-eks-index-gate.mjs OWNER/REPO CANDIDATE_SHA EVIDENCE_DIR
```
