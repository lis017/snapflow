# Git change-aware verification

## Result

| Measurement | Always run | Git change-aware |
| --- | ---: | ---: |
| Lab selections across 14 fixed path cases | 56 | 31 |
| Required lab omissions against those expected selections | 0 | 0 |
| Processes in the incident-only local slice | 2 | 1 |
| Incident-only local slice, elapsed | 19,337 ms | 770 ms |

The elapsed result is one matched local pair, with Node 24.22.3 on the same workstation. Jira runs inside the same Linux Docker image in both arms because the Windows Node loopback intermittently failed. The baseline also runs the actual three-round Elasticsearch fixture in Docker. Both runs passed the Jira recovery acceptance cases; the baseline Elasticsearch run passed. This compares one small part of the verification job and includes container startup. GitHub runner savings, long-term missed-regression rate, and human review time were not measured.

## Safety and reproduction

Shared application and contract gates, shared broker recovery, and browser tests always execute. Only four isolated lab steps use the selection. Each lab has a named ownership rule. Unknown, empty, invalid and unavailable comparisons select all four. Push compares the previous event commit to the checkout; PR compares the merge base to the checkout. Full history and NUL-delimited names avoid shallow-base and escaping errors. Rename detection is disabled so a rename across two labs requires both checks. A real temporary Git repository checks this move, deletion, divergent PR base, missing and zero bases, unknown event and runner output. Shared workflow changes request all four labs.

Run `node --test scripts/ci/verification-impact.test.mjs` for selection and fallback. Run `node scripts/ci/impact-benchmark.mjs baseline FILE` and repeat with `guided`; both require Docker. The baseline command executes present test scripts unconditionally in the measured slice. [Plan](verification-impact-plan.md) · [Measured JSONL](evidence/verification-impact.jsonl).
