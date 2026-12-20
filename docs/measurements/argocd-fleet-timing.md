# Where the guarded Argo CD rollout spends time

## Measured result

| Metric, median of 3 rounds per profile | Native RollingSync with approved pins | Per-Application sync with approved pins |
| --- | ---: | ---: |
| Healthy rollout, all four live contracts | 32.651 s | 17.714 s |
| Coordination and observation | 31.911 s | 16.342 s |
| Pod preparation estimate | 1.000 s | 1.000 s |
| HTTP verification estimate | 0.402 s | 0.372 s |
| Successful green to blue Git revert | 31.920 s | 18.366 s |
| Successful sync operations for the 12 application–SHA pairs | 24 total | 12 total |

Healthy rollout took **14.937 seconds less (45.7%)**. The median coordination and observation bucket dropped by **15.569 seconds**. Each phase has its own median, so their median values can differ slightly from the median of whole runs. The three healthy wall-time samples were 32.651, 31.528 and 33.294 seconds with RollingSync and 17.606, 17.892 and 17.714 seconds with per-Application sync.

All six canary-fault drills left their follower pins, previews and live Deployments on the previous release. The two separate follower-only fault drills kept all three follower live Deployments and their HTTP contracts intact after the canary accepted the new SHA. The healthy-release Git revert completed in all six instrumented trials and restored all four applications at the distinct revert SHA, with blue preview and live contracts.

The experiment uses the current immutable-pin protocol, one canary and three followers. Each cohort receives a new Git SHA only after the previous cohort's applications complete that SHA and return the expected live release and schema. Inside each app the preview Deployment, contract Job and live Deployment keep their original order.

Argo CD's controller log recorded two successful operations for the same green SHA on one Application. The first preview hook passed before the live Deployment changed. A second operation of the same SHA then recreated the hook. The log explained why the retained hook Pod could have a newer creation timestamp than the live Pod. The second operation belongs to orchestration overhead in the attribution, with only the final hook's HTTP interval assigned to the HTTP column.

The pin publisher already controls which applications can see the next SHA. The candidate lets the ApplicationSet generator update the pinned specs and uses per-Application automated sync with self-heal off and a zero retry limit. It keeps the 2-second Argo wave delay in both profiles. The driver records successful completion times by application and SHA. The live contract still requires the correct release and schema after a successful exact-SHA operation.

## Timing method

Wall time starts before publishing the first ApplicationSet pin and stops after all four applications succeed at the new SHA and their live contracts match. For the canary and follower cohort, use the application with the latest recorded successful operation to represent that cohort's critical path. The raw evidence retains the operation and workload timing from every application.

- **Pod preparation estimate** adds the selected preview and live Pod creation-to-Ready intervals and smoke Pod creation-to-container-start intervals.
- **HTTP verification estimate** adds the selected smoke scripts' elapsed monotonic time, the parallel live HTTP approval span for each cohort, and the final four-Service check. Client measurements include the Kubernetes service proxy and kubectl.
- **Coordination and observation** is wall time less those intervals. It includes ApplicationSet publishing, wave waits, Argo CD reconciliation, and observer polling.

The built-in Pod timestamps resolve to whole seconds. A zero recorded interval means both ends share one timestamp second. The smoke script records uptime with centisecond resolution. Scheduling, HTTP and Argo events can be concurrent across follower applications. The phase columns describe one attributed path through each cohort.

Phase-audit mode retains the successful smoke Job until the next hook so the runner can read its Pod and logs. The primary comparison uses this same collection in both arms. A separate one-run pair keeps the original hook cleanup and skips phase collection, to check the speed change without changing that lifecycle. The older 24.948-second median belongs to the previous width experiment and is separate from the matched comparison here.

With original hook cleanup, healthy rollout took **23.993 → 13.631 seconds** and healthy Git revert took **24.389 → 14.137 seconds**, one run per profile. Successful operations for the four new application–SHA pairs fell from 8 to 4. Both original-lifecycle runs also passed the canary fault and the follower-only fault exercises.

## Reproduction

```sh
export KUBECONFIG="$(mktemp -d)/kubeconfig"
kind create cluster --name snapflow-argo-fleet --kubeconfig "$KUBECONFIG" --wait 120s
sh deploy/gitops/prepare.sh
ARGO_FLEET_SYNC_DRIVER=rolling node scripts/verify-argocd-fleet.mjs timing
kubectl -n argocd rollout restart statefulset/argocd-application-controller
kubectl -n argocd rollout status statefulset/argocd-application-controller --timeout=180s
ARGO_FLEET_SYNC_DRIVER=application node scripts/verify-argocd-fleet.mjs timing
kind delete cluster --name snapflow-argo-fleet --kubeconfig "$KUBECONFIG"
```

Use `ARGO_FLEET_ROUNDS=1 ARGO_FLEET_PHASE_TRACE=0` for the original hook lifecycle. The local data is from kind Kubernetes 1.37.0, Argo CD 3.5.12 and BusyBox 1.37 on one node. The runner uses synthetic contracts and fixed Git pins. Multi-cluster timing, production load and continuous availability were outside the experiment.

[Instrumented RollingSync](evidence/argocd-fleet-timing-default.jsonl) · [Instrumented per-Application sync](evidence/argocd-fleet-timing-application.jsonl) · [RollingSync controller completion events](evidence/argocd-fleet-timing-rolling-events.jsonl) · [Original hook cleanup pair](evidence/argocd-fleet-timing-original.jsonl)

[Measurement plan](argocd-fleet-timing-plan.md) · [Sync-wave behavior](https://argo-cd.readthedocs.io/en/release-3.5/user-guide/sync-waves/) · [Automated sync semantics](https://argo-cd.readthedocs.io/en/release-3.5/user-guide/auto_sync/#automated-sync-semantics)
