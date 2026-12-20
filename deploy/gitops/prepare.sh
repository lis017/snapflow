#!/bin/sh
set -eu

: "${KUBECONFIG:?Set a dedicated kubeconfig}"
case "$(kubectl config current-context)" in
  kind-snapflow-argo-lab|kind-snapflow-argo-fleet) ;;
  *) echo "Requires an isolated GitOps lab context" >&2; exit 1 ;;
esac
manifest=$(mktemp)
trap 'rm -f "$manifest"' EXIT
curl -fsSL --retry 3 \
  https://raw.githubusercontent.com/argoproj/argo-cd/v3.5.12/manifests/core-install.yaml \
  -o "$manifest"
kubectl create namespace argocd
kubectl apply --server-side --force-conflicts -n argocd -f "$manifest"
kubectl -n argocd patch configmap argocd-cm --type merge \
  -p '{"data":{"timeout.reconciliation":"5s","timeout.reconciliation.jitter":"0s"}}'
kubectl -n argocd rollout status deployment/argocd-repo-server --timeout=240s
kubectl -n argocd set env deployment/argocd-applicationset-controller \
  ARGOCD_APPLICATIONSET_CONTROLLER_ENABLE_PROGRESSIVE_SYNCS=true
kubectl -n argocd rollout status deployment/argocd-applicationset-controller --timeout=180s
kubectl -n argocd rollout restart statefulset/argocd-application-controller
kubectl -n argocd rollout status statefulset/argocd-application-controller --timeout=180s
