# Helm 설정 변경과 롤백

Spring Boot는 ConfigMap에서 주입된 환경변수를 기동 시 읽는다. 차트는 렌더링된 ConfigMap 체크섬을 Pod 템플릿에 넣는다. 설정 변경은 새 Pod를 만들고, 같은 설정을 재적용하면 기존 Pod를 유지한다. `values.schema.json`은 지원하지 않는 쿠키 이름을 렌더링 전에 거부한다.

DB 비밀번호는 기존 외부 Secret을 참조한다. 비밀번호를 교체할 때는 기존 Secret의 데이터를 덮어쓰지 말고 불변 Secret을 새 이름으로 준비해 `database.existingSecret`을 바꾼다. 복귀 가능한 기간 동안 이전 Secret과 DB가 받아들이는 이전 자격 증명을 함께 유지해야 한다. Helm은 Secret의 **참조**를 복구한다. DB 자격 증명과 외부 Secret 삭제 시점은 별도로 관리한다.

`helm upgrade --atomic`은 준비되지 않는 후보의 실패를 기록하고 이전 릴리스로 되돌린다. 차트의 `helm test`는 클러스터 내부에서 릴리스 마커와 실제 세션 쿠키 이름을 확인한다. Service로부터 HTTP 응답을 받지 못한 경우에는 요청을 최대 3회 시도한다. HTTP 오류나 응답 내용 불일치는 즉시 실패한다.

0.1.x에서 올릴 때는 관리 중인 값 파일로 새 차트 기본값을 덮어쓰고 `--reuse-values`를 생략한다.

## 격리 클러스터에서 재현

Docker, kind, kubectl, Helm 3, Node.js 24로 저장소 루트에서 실행한다.

```sh
export KUBECONFIG="$(mktemp)"
trap 'kind delete cluster --name snapflow-helm-config --kubeconfig "$KUBECONFIG"; rm -f "$KUBECONFIG"' EXIT
docker build --provenance=false --sbom=false -t snapflow-operations:local .
kind create cluster --name snapflow-helm-config --kubeconfig "$KUBECONFIG" --wait 120s
kind load docker-image --name snapflow-helm-config snapflow-operations:local
helm lint deploy/helm/snapflow
HELM_CONFIG_ROUNDS=3 node scripts/verify-helm-config.mjs > helm-config-evidence.jsonl
```

GitHub Actions의 `Operations validation`은 1쌍을 실행하고 관측 로그를 아티팩트에 저장한다. 실험은 새 namespace에 합성 자격 증명을 준비하고, 디스크나 외부 배포 환경을 사용하지 않는다.

- [수용 기준](../../../docs/measurements/helm-config-release-plan.md)
- [Helm 차트 체크섬 패턴](https://docs.helm.sh/docs/howto/charts_tips_and_tricks/)
- [Kubernetes ConfigMap 환경변수 동작](https://kubernetes.io/docs/concepts/configuration/configmap/)
