# SnapFlow Kubernetes 롤아웃 실습

실제 배포 워크플로에서 다음 인덱스 추가를 적용하는 방법은 [배포 전 마이그레이션 가드](../../docs/measurements/guarded-index-deployment.md)를 참고한다.

격리된 네임스페이스에 SnapFlow와 실습용 MySQL을 배치한다. MySQL은 클러스터 내부 Service이며 Pod가 교체되면 실습 데이터가 초기화된다. SnapFlow Deployment는 홈페이지 readiness 검사와 `maxUnavailable: 0`으로 후보 Pod가 준비될 때까지 기존 Pod를 유지한다. [Kubernetes 롤링 업데이트](https://kubernetes.io/docs/tasks/run-application/update-deployment-rolling/)

EKS 실습은 [eksctl 설정](eksctl.yaml)을 복사해 고유 클러스터 이름과 관리자 공인 IPv4 `/32`를 넣고 시작한다. 단일 워커는 퍼블릭 서브넷을 사용하며 SSH와 NAT 게이트웨이는 끈다. ECR에는 이 실습의 이미지 3개만 저장한다. [eksctl 클러스터 구성](https://docs.aws.amazon.com/eks/latest/eksctl/creating-and-managing-clusters.html)

1. 기본 Dockerfile의 정상 이미지를 레지스트리에 올리고, `Dockerfile.faults`의 `missing-entry`, `invalid-start-url` 단계로 장애 주입 이미지 두 개를 빌드한다. 실습마다 별도 레지스트리를 사용한다.
2. 격리된 네임스페이스에 `mysql-credentials` Secret의 `password` 키를 생성한다. `workloads.yaml`에서 앱 이미지와 `RELEASE_ID`를 기준 이미지와 Git SHA로 바꿔 적용한다.
3. 임시 공개 실습에는 `tunnel.yaml`을 적용해 클러스터 내부 앱을 HTTPS로 연결한다. 공개 `*.run.pinggy-free.link` 주소는 `kubectl logs pod/public-smoke-pinggy`에서 찾는다. [Pinggy 임시 HTTPS 터널](https://pinggy.io/)
4. 아래 두 명령을 실행해 초기 버전과 장애 두 종류를 확인한다. 같은 공개 홈페이지 응답을 두 점검이 공유하고, 스모크 점검이 정적 자산까지 확인한다. 3회 관찰 후 자동으로 이전 Deployment 리비전을 적용한다. 복구 판정에는 이전 릴리스 표시와 스모크 4개가 모두 필요하다.

```sh
node scripts/staging-release.mjs check "$PUBLIC_URL" "$BASELINE_SHA"
node scripts/staging-release.mjs k8s-compare "$PUBLIC_URL" "$IMAGE_REPOSITORY" "$NAMESPACE"
```

탐지 시간은 후보 롤아웃 완료 뒤 첫 관찰 시작부터 오류 반환까지다. 롤백 시간은 첫 롤백 명령 직전부터 공개 주소의 스모크가 기준 버전에서 통과할 때까지다. 3회 관찰을 위한 대기가 이 둘 사이에 있다. 공개 스모크는 응답 캐시를 피하고 JavaScript의 HTTP 상태, MIME 유형, 첫 바이트를 검사한다. 번들 다운로드 시간은 이 측정에 포함하지 않는다.

실습 종료 시 터널과 고유한 실습용 워커·클러스터·디스크·네트워크·이미지 레지스트리를 정리한다.
