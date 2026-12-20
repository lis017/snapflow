# Argo CD ApplicationSet fleet failure containment

This report records the initial native RollingSync comparison at public commit `1035f78`. The current runner uses independently pinned cohorts after a later ordering regression. [Current width comparison and pin gate](argocd-fleet-width.md).

| Three runs per arm, four Applications per run | AllAtOnce | RollingSync |
| --- | ---: | ---: |
| Applications that started the bad revision | 12/12 | 3/12 (canaries only) |
| Follower preview changes for the bad revision | 9/9 | 0/9 |
| Live Deployment UID or generation changes during the bad attempt | 0 | 0 |
| Previous-version HTTP samples that matched | 168/168 | 168/168 |
| Revert to blue, then successful green promotion | 3/3 | 3/3 |
| Green final sync interval peak per run | 4, 4, 4 | 1, 1, 1 |
| Green from applying the new ApplicationSet SHA through all four live HTTP checks | 7,298 / 8,459 / 7,927 ms | 30,409 / 30,387 / 30,876 ms |

Median green completion rose from **7.927 s to 30.409 s** while the observed bad syncs fell from **12 to 3**. After the expected failure became terminal, each arm sampled for at least 12 seconds (14 observations per round across all four Services). The live Deployment fingerprints were compared before release and after the interval. A follower on an unchanged blue manifest can compare equal to the Git revert SHA without issuing a new sync, so recovery requires the exact comparison revision and blue HTTP contract there. A mutated preview requires an actual successful sync.

The paired logs came from Docker Desktop with kind Kubernetes 1.37.0, Argo CD 3.5.12 and BusyBox 1.37. The control resources were removed before the candidate arm. Baseline implementation commit on public main: `3f4dd34`. [AllAtOnce JSONL](evidence/argocd-fleet-baseline.jsonl) · [RollingSync JSONL](evidence/argocd-fleet-rolling.jsonl).

Separate recovery drill: after the canary failed, the ApplicationSet controller Deployment rolled to a fresh pod. During 12.312 seconds after readiness, no follower started the bad revision and the live contracts matched in all 56 samples. Git revert and the next normal promotion then completed. This single drill is excluded from the table. [Controller restart JSONL](evidence/argocd-fleet-restart.jsonl).

## Why a second gate

The existing preview HTTP hook protects a single live Deployment. With AllAtOnce the same broken Git revision still starts a sync and changes every destination's preview. This drill places the same hook behind two ApplicationSet stages: one canary and three followers. RollingSync waits for the prior stage to be Synced and Healthy, and the configured per-stage maxUpdate is one. Generated Applications have no independent automated sync policy in this mode.

Healthy alone was insufficient: the broken canary still reported Healthy at the Application level, because the rollback-safe serving Deployment remained ready. The exact operation revision failed and the Application remained OutOfSync. Check the Argo CD operation, its Git SHA, and the actual preview and live HTTP contracts. Avoid using a UI health badge alone to approve promotion.

## Reproduction

Use a dedicated kubeconfig and a disposable kind cluster. `prepare.sh` pins Argo CD and enables progressive syncs for the lab. Git pushes here go to a private synthetic bare repo on the Docker kind bridge. Assigning a pinned SHA to the ApplicationSet is the local release input.

```sh
export KUBECONFIG="$(mktemp -d)/kubeconfig"
kind create cluster --name snapflow-argo-fleet --kubeconfig "$KUBECONFIG" --wait 120s
sh deploy/gitops/prepare.sh
node scripts/verify-argocd-fleet.mjs baseline
ARGO_FLEET_SYNC_DRIVER=rolling node scripts/verify-argocd-fleet.mjs rolling
ARGO_FLEET_SYNC_DRIVER=rolling ARGO_FLEET_ROUNDS=1 ARGO_FLEET_RESTART_AFTER_FAILURE=1 node scripts/verify-argocd-fleet.mjs rolling
kind delete cluster --name snapflow-argo-fleet --kubeconfig "$KUBECONFIG"
```

Each mode uses its own fixture names. For a controlled comparison start each mode with no previous-mode workloads. GitOps validation runs one baseline and one staged round and uploads JSONL results. The local drill tests four namespaces on one kind node. It does not measure multi-cluster network partitions, continuous availability, or a global Kubernetes API concurrency limit. Operation overlap in the report refers to the final operation state timestamps with one-second resolution. The two methods have different expected successful release latency: a wider concurrent rollout trades containment for speed.

[Plan](argocd-fleet-plan.md) · [Argo CD 3.5 Progressive Syncs](https://argo-cd.readthedocs.io/en/release-3.5/operator-manual/applicationset/Progressive-Syncs/)
