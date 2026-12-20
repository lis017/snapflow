# Argo CD follower rollout width and failed-cohort containment

## Results

| Follower width | Normal promotion samples (seconds) | Median (seconds) | Followers started on canary failure | Failed follower previews after a valid canary | Failed follower live changes |
| --- | --- | ---: | --- | --- | --- |
| 1 | 44.419, 47.043, 44.181 | 44.419 | 0, 0, 0 | 1, 1, 1 | 0, 0, 0 |
| 2 | 36.087, 37.360, 34.563 | 36.087 | 0, 0, 0 | 2, 2, 2 | 0, 0, 0 |
| 3 | 24.948, 25.631, 23.944 | 24.948 | 0, 0, 0 | 3, 3, 3 | 0, 0, 0 |

Width three reduced the guarded width-one median by **19.471 s (43.8%)**. The 30-second reduction target was above the gain observed from this width change. Width three is the default for this lab because it produced the fastest completion while preserving the canary boundary. When a defect was specific to followers, width three allowed all three previews to attempt it. Each existing serving Deployment stayed in place and matched its previous HTTP contract. Width two limited that preview impact to two per run and added 11.139 s to the median.

During the canary faults, previous-version HTTP contracts matched in 472/472 post-failure samples across all four services. During the follower faults, all 357 follower HTTP samples matched the previous release. No follower started a healthy release before its canary's recorded success in the 27 observed follower promotions. Git revert restored the intended state for all nine canary-fault drills and all nine follower-fault drills. Two read calls were retried outside the normal timing windows. Every completed normal timing window had zero read or apply retries. [Nine complete comparisons](evidence/argocd-fleet-width.jsonl).

## Why the gate had to change

In a fresh rerun of public revision `1035f78`, the final operation record for one follower started at 06:19:48Z and recorded the same Git SHA as the canary, whose operation finished at 06:19:53Z. Two final intervals overlapped with the configured follower cap of one. The synthetic payload passed the HTTP contract, and the ordering assertion failed. [Unmodified control log](evidence/argocd-fleet-width-native-race.jsonl).

The lab now publishes immutable Git pins one cohort at a time. A successful exact-revision operation, synced and healthy state, and the live HTTP version and schema must all match before the next cohort receives the new pin. A failed operation or HTTP check stops advancement. A revert uses a new commit; an unchanged namespace can accept the exact revert revision with a synced, healthy comparison and matching HTTP contract without claiming a new operation ran there. RollingSync remains enabled, but the width limit is also enforced by which Applications can see the new SHA.

## Measurement design

A healthy rollout begins at the first ApplicationSet pin write and ends when all four live HTTP contracts and their successful Git operations are verified. First, a bad release is aimed at the canary and must not revise any follower pin. After intended failure, the runner observes the old live response for at least 12 seconds, applies a revert, and verifies recovery. After timing the next healthy rollout, a separate release serves a valid new contract in the canary folder and an incompatible one in the follower folder at the same Git SHA. The first follower cohort fails; subsequent follower pins must remain at the previous SHA. Each failed follower is counted by its operation, preview change and contract. Live Deployment fingerprints are compared before and after failure, and HTTP is sampled during the post-failure observation interval.

One isolated kind Kubernetes 1.37.0 node, Argo CD 3.5.12 and identical BusyBox 1.37 HTTP workloads. The three widths ran serially in three rotated blocks. The only difference in the paired runs is cohort width; both the per-Application hook and the pin promotion rule are shared. The experiment uses namespaces on one cluster and synthetic HTTP requests. Production rollout latencies, regional failures, and continuous availability were outside the measurement.

Windows Kubernetes API connection errors interrupted trials. The experiment discarded incomplete results and reran the same matrix positions. The runner retries transient reads and an identical declarative apply when its OpenAPI discovery failed before the write. It records retries inside the timed interval. The local experiment uses one publisher per ApplicationSet.

## Reproduction

```sh
export KUBECONFIG="$(mktemp -d)/kubeconfig"
kind create cluster --name snapflow-argo-fleet --kubeconfig "$KUBECONFIG" --wait 120s
sh deploy/gitops/prepare.sh
node --test deploy/gitops/promote-fleet.test.mjs
ARGO_FLEET_SYNC_DRIVER=rolling node scripts/verify-argocd-fleet.mjs matrix
kind delete cluster --name snapflow-argo-fleet --kubeconfig "$KUBECONFIG"
```

The connected GitOps workflow repeats one block and retains its own JSONL artifact. The matrix ignores the default width when comparing the three values. [Plan](argocd-fleet-width-plan.md) · [Argo CD Progressive Syncs](https://argo-cd.readthedocs.io/en/release-3.5/operator-manual/applicationset/Progressive-Syncs/)
