#!/bin/sh
set -eu

: "${KUBECONFIG:?Set a dedicated kubeconfig}"
test "$(kubectl config current-context)" = kind-snapflow-argo-lab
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
kubectl -n argocd rollout restart statefulset/argocd-application-controller
kubectl -n argocd rollout status statefulset/argocd-application-controller --timeout=180s
