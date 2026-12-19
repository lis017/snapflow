# Argo CD에서 드리프트 복구와 후보 승격 검증

[사전 수용 기준](argocd-gitops-plan.md) · [명령형 HTTP 로그](evidence/argocd-gitops-baseline.jsonl) · [Argo CD HTTP·커밋 로그](evidence/argocd-gitops-guarded.jsonl)

| 관측 지표 | readiness 확인 후 명령형 적용 | Argo CD self-heal 및 미리 보기 동기화 |
| --- | --- | --- |
| replica 0 드리프트 뒤 수동 복구 명령 | 3회 | 0회 |
| 드리프트 복구 경과 | 8초 관측 뒤 수동 적용 0.73 · 0.73 · 0.75초 | 변경 요청부터 정상 응답 0.92 · 1.83 · 0.93초 |
| 드리프트 관측의 비정상 HTTP 표본 | 84건 | 6건 |
| readiness 200인 결함 후보가 사용자 경로에 노출 | 34건 | 0건 / 119표본 |
| 정상 Git 승격 및 후속 revert | 적용으로 정상·이전 릴리스 확인 | 각각 3/3. 기능 정상 표본 합계 287/287 |
| 정상 릴리스의 Git revert→이전 릴리스 HTTP 확인 | — | 15.53 · 15.28 · 14.95초 |

preview는 wave -2에서 먼저 준비된다. wave -1의 Sync Job이 해당 릴리스의 HTTP 계약을 확인한 뒤에만 wave 0의 serving Deployment가 바뀐다. 초기 실험에서 Argo CD 기본 오류 재시도가 의도적으로 틀린 입력까지 되풀이했다. 이 게이트에는 재시도 0을 명시하고, 실패 커밋을 되돌린 새 커밋으로 동기화하는 경로를 검증했다. 결함 후보 3개 모두 루트 readiness는 200이고 계약은 틀렸으며, 실패 뒤 serving Deployment의 세대가 그대로였음을 확인했다.

Argo CD Application과 Project는 시험 Git 주소 및 대상 namespace 하나를 사용한다. Git에는 blue→bad→revert→green→revert가 기록된다. 배포와 복귀의 상태는 각 커밋 SHA와 사용자 경로 응답을 함께 비교했다. Git daemon은 격리된 Docker 브리지에만 열렸고 읽기 전용 시험 저장소를 제공했다.

Windows Docker Desktop의 단일 노드 kind Kubernetes 1.37.0, Argo CD 코어 3.5.12, BusyBox 1.37 합성 HTTP 워크로드에서 조건별 세 번 실행했다. Git 폴링 간격은 5초, HTTP는 약 300ms 간격이다. 명령형 대조군의 드리프트 경과와 GitOps 자동 복구는 시작 기준이 다르므로 시간 단축률을 계산하지 않았다. 복구 표본은 API 서버의 Service 프록시에서 관측했다. 운영 사용자 트래픽과 실제 SnapFlow 결제·개인정보는 사용 범위 밖이다.

## 재현 명령

```sh
export KUBECONFIG="$(mktemp)"
trap 'kind delete cluster --name snapflow-argo-lab --kubeconfig "$KUBECONFIG"; rm -f "$KUBECONFIG"' EXIT
kind create cluster --name snapflow-argo-lab --kubeconfig "$KUBECONFIG" --wait 120s
sh deploy/gitops/prepare.sh
node scripts/verify-argocd-gitops.mjs baseline > argocd-baseline.jsonl
node scripts/verify-argocd-gitops.mjs guarded > argocd-guarded.jsonl
```

GitHub Actions의 Linux 클러스터에서도 각 조건을 1회 실행해 통과했고 아티팩트를 보관했다. Git 데몬은 시험 저장소의 소유자 UID로 실행한다. [GitOps validation](https://github.com/lis017/snapflow/actions/runs/50426297554) · [자동 동기화 정책](https://argo-cd.readthedocs.io/en/stable/user-guide/auto_sync/) · [동기화 단계와 wave](https://argo-cd.readthedocs.io/en/stable/user-guide/sync-waves/)
