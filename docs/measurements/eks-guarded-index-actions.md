# AWS EKS 인덱스 가드 실습 기록

2026-12-17에 AWS EKS 1.35와 MySQL 8.4.13을 구성하고 Flyway V6까지 적용한 상태에 합성 캠페인 10만 건을 적재했다. 기준 릴리스는 임시 공개 HTTPS에서 스모크 검사 4/4를 통과했다. `Deploy SnapFlow to EKS`를 같은 커밋에서 두 번 실행했다. [당시 로그와 Actions 단계 결과](evidence/eks-guarded-index-attempts.jsonl)

| 실행 | 확인한 마지막 결과 | 스키마 가드 / 후보 스모크 |
| --- | --- | --- |
| [50078699245](https://github.com/lis017/snapflow/actions/runs/50078699245) | IAM이 GitHub OIDC 주체를 거부 | 둘 다 건너뜀 |
| [50079585940](https://github.com/lis017/snapflow/actions/runs/50079585940) | 불변 주체 형식으로 IAM 신뢰 정책을 수정해 인증에 성공. 이미지 빌드 뒤 ECR 레이어 업로드가 연결 시간 초과로 종료 | 둘 다 건너뜀 |

AWS의 락 타임아웃 직후 인덱스 수, 구버전 유지, 자동 재시도 후 인덱스 적용 및 후보 릴리스 스모크 결과는 미측정이다. 같은 마이그레이션 가드가 로컬 kind에서 통과한 결과는 [로컬 검증 기록](guarded-index-deployment.md)에 있다.

## ECR 업로드 실패 대응

이미지를 한 번 빌드하고 같은 태그로 최대 3번 푸시하도록 워크플로를 수정했다. 명령이 실패해도 변경 불가 태그가 ECR에 등록됐으면 그 다이제스트를 쓴다. 다이제스트가 끝까지 없으면 배포에 넘길 이미지가 설정되기 전에 단계를 실패시킨다.

로컬 Bash에서 AWS CLI, Docker, 대기 명령을 모의해 동일한 첫 번째 푸시 실패를 재현했다. 기존 단계는 푸시 1회에서 종료했고, 수정한 단계는 재빌드 없이 두 번째 푸시에서 성공했다. 응답 유실 시 태그 재조회, 지속 실패 시 3회에서 종료, 기존 태그 재사용도 확인했다. AWS에서의 재시험은 미실행이다. [모의 검증 로그](evidence/eks-ecr-push-retry-mock.jsonl)

## EKS 재현

`snapflow-gate-lab-`로 시작하는 전용 EKS 클러스터의 `snapflow-gate` 네임스페이스에서 앱과 MySQL을 준비한다. [가드 설정](guarded-index-deployment.md)에 따라 GitHub `eks` 환경을 설정하고 `EKS_EXERCISE_ENABLED=true`를 추가한다. MySQL Pod의 `MYSQL_ROOT_PASSWORD`는 장애 주입용 관리자 접속에 사용한다. GitHub Actions는 별도의 제한된 DB 계정으로 동작한다.

`kubectl` 컨텍스트와 `gh` 인증을 확인하고, `main`의 후보 SHA와 새 저장 경로를 인자로 전달한다. 스크립트는 유휴 읽기 락을 유지해 가드가 배포를 차단하는 경우와, 활성 읽기 락에 의해 MySQL 오류 1205가 발생한 직후 테스트 연결을 끊어 가드가 재시도하는 경우를 실행한다. 각 단계의 인덱스 개수, Deployment 세대·릴리스, Actions 결과와 아티팩트를 확인한다.

```sh
node scripts/verify-eks-index-gate.mjs OWNER/REPO CANDIDATE_SHA EVIDENCE_DIR
```
