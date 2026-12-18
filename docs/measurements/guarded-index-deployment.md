# 배포 전 인덱스 마이그레이션 가드

공개 EKS 배포용 GitHub Actions 워크플로에서 후보 이미지를 고정한 뒤 Kubernetes Job을 먼저 실행한다. Job이 성공해야 앱 Deployment를 패치하고, 이후 HTTPS에서 릴리스 SHA와 스모크 테스트를 확인한다. 기존 Flyway V6에는 변경이 없다. [앞선 API 부하 실측](mysql-schedule-live-migration.md)

## 다음 인덱스 변경 적용

1. 기존 SnapFlow Deployment와 Flyway V6까지 적용된 MySQL이 있는 환경에서 사용한다. `eks` GitHub 환경에 `AWS_REGION`, `ECR_REPOSITORY`, `EKS_CLUSTER`, `EKS_NAMESPACE`, `PUBLIC_DEPLOYMENT_URL`, `AWS_ROLE_ARN` 변수를 설정한다. ECR 저장소는 변경 불가 태그를 사용하고 클러스터 버전에 맞춰 `KUBECTL_VERSION`을 지정한다. [GitHub의 AWS OIDC 설정](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws)
2. 네임스페이스에 `snapflow-index-db` Secret을 준비한다. 키는 `url`, `username`, `password`다. 마이그레이션 계정에는 대상 스키마의 `SELECT`, `ALTER`, `INDEX`와 Performance Schema의 `setup_instruments`, `metadata_locks`, `threads` 읽기 권한을 부여한다. 메타데이터 락 계측을 활성화한다.
3. 다음 변경을 `deploy/kubernetes/index-migration.json`에 추가한다. 한 파일은 한 InnoDB 테이블의 일반 BTREE 인덱스 추가를 표현한다. 다음은 형식 예시다.

```json
{
  "table": "campaign",
  "indexes": [
    { "name": "example_owner_status_idx", "columns": ["owner_id", "status"] }
  ]
}
```

4. `main`에서 `Deploy SnapFlow to EKS`를 실행한다. DB 이름 단위의 자문 락으로 가드 실행을 직렬화한다. 유휴 트랜잭션이나 대기 중인 락이 보이면 최대 1초 동안 DDL 제출을 미룬다. 검사 직후 새 락이 생길 수 있으므로 같은 MySQL 세션에서 메타데이터 락 대기도 1초로 제한한다. 이 제한은 개별 락 획득에 적용된다. [MySQL lock_wait_timeout](https://dev.mysql.com/doc/refman/8.4/en/server-system-variables.html#sysvar_lock_wait_timeout)
5. 가드 대기 초과나 MySQL 오류 1205는 대상 인덱스가 모두 없는지 확인하고 0.5초, 1초 간격으로 최대 3회까지 시도한다. 다른 SQL 오류나 부분 적용·정의 불일치는 배포를 멈춘다. 동일 정의가 모두 있으면 적용 완료로 처리한다. Job 컨트롤러의 별도 재시도는 꺼 두었다.

GitHub Actions OIDC 신뢰 정책의 `sub`는 `eks` 환경까지 정확히 일치시킨다. 이 저장소는 불변 주체 형식을 사용하므로 `gh api repos/OWNER/REPO/actions/oidc/customization/sub`의 `sub_claim_prefix` 뒤에 `:environment:eks`를 붙인다. [GitHub OIDC 주체 형식](https://docs.github.com/en/actions/reference/security/oidc)

인덱스 변경이 없는 배포에서는 계획 파일이 없어도 롤아웃한다. 인덱스가 필요한 릴리스는 계획을 커밋하고 대상 환경 전체에 적용할 때까지 유지한다.

인덱스 추가는 한 `ALTER TABLE ... ALGORITHM=INPLACE, LOCK=NONE` 문장으로 실행한다. 검증 범위는 한 테이블과 한 문장이다. 앱 롤아웃 실패 시에도 앞서 성공한 추가 인덱스는 남으므로, 기존 앱과 호환되는 추가 변경에 사용한다. [MySQL 원자적 DDL](https://dev.mysql.com/doc/refman/8.4/en/atomic-ddl.html)

## 검증 결과

MySQL 8.4.13과 로컬 kind에서 합성 캠페인 10만 건을 가진 테이블로 배포 명령을 실습했다. 매회 새 네임스페이스로 초기화해 여섯 사례를 각 3회 재현했다.

| 조건 | 실측 결과 |
| --- | --- |
| 유휴 읽기 트랜잭션 유지 | 3/3회 사전 검사 3회 소진. 대상 인덱스 0개, 이전 릴리스 유지 |
| 활성 읽기 트랜잭션으로 DDL 락 대기 | 오류 1205 처리 구간 중앙값 1.068초. 3/3회 타임아웃 직후 인덱스 0개, 락 해제 후 두 번째 시도에서 2개 적용 및 롤아웃 성공 |
| 성공한 계획 재실행 | 3/3회 `already_applied`로 처리. 인덱스 2개 유지 |
| 분리 DDL 대조군에서 두 번째 인덱스 실패 | 3/3회 첫 번째 인덱스 1개가 남음 |
| 통합 DDL에서 두 번째 인덱스의 컬럼 오류 | 3/3회 신규 인덱스 0개, 이전 릴리스 유지 |
| 이미 하나만 적용된 상태 | 3/3회 기존 1개를 보존하고 롤아웃 차단 |

타이머는 각 시도 시작부터 스키마 상태 확인 뒤 이벤트를 기록할 때까지다. 재시도에 성공한 두 번째 시도는 중앙값 0.838초였으며 Job 스케줄링, 재시도 간 대기, 앱 롤아웃 시간은 포함하지 않는다. AWS EKS의 GitHub Actions 실행과 운영 트래픽에서의 지연은 이번 측정 범위에 포함되지 않았다.

[3회 재현 원시 로그](evidence/guarded-index-deployment.jsonl) · [후속 AWS EKS 실습 및 Actions 실행 결과](eks-guarded-index-actions.md)

## 재현

```sh
docker build -t snapflow-index-gate:local .
kind load docker-image snapflow-index-gate:local --name YOUR_LOCAL_CLUSTER
node scripts/verify-index-deployment.mjs
```

현재 컨텍스트가 `kind-`로 시작하는 경우에만 테스트를 실행한다. 각 검증은 실습 전용 네임스페이스와 합성 데이터를 사용한다. EKS 배포 워크플로의 AWS 실행에는 별도 환경 설정이 필요하다.
