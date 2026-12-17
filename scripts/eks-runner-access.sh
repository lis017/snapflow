#!/usr/bin/env bash
set -euo pipefail

: "${EKS_CLUSTER:?Set EKS_CLUSTER}"
: "${RUNNER_TEMP:?Set RUNNER_TEMP}"
state="$RUNNER_TEMP/snapflow-eks-runner-cidr"

cluster_network() {
  aws eks describe-cluster --name "$EKS_CLUSTER" --query 'cluster.resourcesVpcConfig' --output json
}

change_cidrs() {
  local update status
  update=$(aws eks update-cluster-config --name "$EKS_CLUSTER" --resources-vpc-config "$1" \
    --query 'update.id' --output text)
  for ((attempt=0; attempt<60; attempt++)); do
    status=$(aws eks describe-update --name "$EKS_CLUSTER" --update-id "$update" --query 'update.status' --output text)
    case "$status" in
      Successful) return 0 ;;
      Failed|Cancelled) echo "EKS endpoint update $status" >&2; return 1 ;;
    esac
    sleep 5
  done
  echo "EKS endpoint update timed out" >&2
  return 1
}

case "${1:-}" in
  open)
    network=$(cluster_network)
    jq -e '.endpointPublicAccess == true' <<<"$network" >/dev/null
    ip=$(curl --fail --silent --show-error --max-time 10 https://checkip.amazonaws.com)
    [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]
    cidr="$ip/32"
    if jq -e --arg cidr "$cidr" '.publicAccessCidrs | index($cidr) != null' <<<"$network" >/dev/null; then
      exit 0
    fi
    printf '%s\n' "$cidr" > "$state"
    config=$(jq -c --arg cidr "$cidr" '{publicAccessCidrs: (.publicAccessCidrs + [$cidr])}' <<<"$network")
    change_cidrs "$config"
    ;;
  close)
    [[ -s "$state" ]] || exit 0
    cidr=$(<"$state")
    network=$(cluster_network)
    if ! jq -e --arg cidr "$cidr" '.publicAccessCidrs | index($cidr) != null' <<<"$network" >/dev/null; then
      exit 0
    fi
    config=$(jq -c --arg cidr "$cidr" '{publicAccessCidrs: (.publicAccessCidrs - [$cidr])}' <<<"$network")
    jq -e '.publicAccessCidrs | length > 0' <<<"$config" >/dev/null
    change_cidrs "$config"
    rm -f "$state"
    ;;
  *) echo "Usage: eks-runner-access.sh open|close" >&2; exit 2 ;;
esac
