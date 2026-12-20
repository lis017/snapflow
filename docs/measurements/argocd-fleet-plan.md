# Argo CD ApplicationSet fleet rollout plan

- Work type: deployment containment and recovery (M). Baseline starts before implementing the staged policy.
- Run on isolated kind, Argo CD 3.5.12 and one read-only synthetic Git endpoint. Use four Applications with the same served HTTP workload, preview hook and immutable Git revision in both arms.
- Baseline: ApplicationSet AllAtOnce with automated sync. Candidate: stage one canary, then three followers at most one concurrent sync. Keep the existing per-Application hook active in both arms.
- Use identical blue, schema-breaking bad, Git revert and green revisions. Run at least three complete rounds per arm. Compare how many Applications start or complete the bad revision, how many preview deployments are mutated, and how many serving contracts change. Record temporary exposure and recovery by inspecting live HTTP, Git revisions and Application operations.
- Require the canary to actually fail. After failure, observe all followers for at least 12 seconds (multiple reconciliation intervals) with no bad operation or preview change. Require revert to restore reconciliation and the next valid rollout to finish everywhere; prove sequential rollout by observing operation start/finish bounds. Only publish clean completed rounds in the headline. Compare namespace simulations and report the observation window, data points and limits.
