# Checked swarm reviews

Set `RB_CONFIG_SWARM=on` with the API engine. Set `RB_CONFIG_PROFILE` to opt in to checked coverage. Leave it unset to keep the legacy completion, retry and timing rules.

| Profile | Fast second looks | Default fast hedging |
|---|---|---|
| `balanced` | Up to three follow-ups when time permits | On |
| `maximum-quality` | Up to three follow-ups when time permits | On |
| `economy` | Follow up on incomplete evidence or unresolved work | Off |

The profiles keep the selected models, tasks, copies, whole-change passes, context, verification settings and merge rules. Balanced and maximum-quality currently use the same swarm policy. Even a fast reviewer must support a clean submission with a checklist. Each copy and each voter has a separate conversation. The scheduler groups requests by a digest of the model, system message, tools and shared prompt prefix. No answer is shared.

## Completion and recovery

Each submission supplies `findings` and `checked`. Each numbered step needs one distinct observation in task order, at most 300 characters, with a real path and line at head. For instance, `src/pool.ts:35 acquire rejects negative limits before allocation` describes both the evidence and the result. A deleted line can use its line number in the patch, such as `diff:42 removed the only legacy flag`. Checked reviewers read missing evidence before submitting. Compact ranges and comma-separated lists of up to 20 lines are accepted when every cited line was visible. Correction messages identify the affected steps. Reviewers list concrete work blocking a step in `unresolved`. They record any remaining uncertainty after completing a check in the observation itself. These checks establish the structure and location of evidence. They cannot prove the model reasoned correctly.

In a profiled review, `swarm.json` keeps the existing `agents[].status` and adds `agents[].completion`.

| Completion | Meaning |
|---|---|
| `completed_clean` | Every step supported, no findings |
| `completed_with_findings` | Every step supported, one or more valid proposals |
| `incomplete` | Work left open, missing or insufficient evidence, or time or turns exhausted |
| `failed` | Provider or application failure |
| `truncated` | The response was cut off |
| `invalid_submission` | Malformed submission or invalid proposed findings |

A reviewer can correct an answer in its existing conversation up to twice, within its turn and time limits. A malformed finding needs a valid proposal in a later, complete submission. A correction that duplicates a saved proposal counts toward the repair and goes to verification once. A job that times out or still lacks a valid submission can start one fresh conversation within the remaining budget. That conversation must supply its own checklist. It starts without earlier validation errors and keeps usable proposals for verification.

If provider retries fail before an optional second look returns a reply, the job keeps its validated result for this run only. It cannot resume from incremental state on the next run. Once the reviewer responds, even with a tool request, it must complete the new work. Every required verification vote still counts toward coverage.

`coverage.completed` and `coverage.planned` in `swarm.json` and `summary.coverage` in `inference.json` count reviewer jobs, including independent copies, plus one job per voter per verification batch once verification starts. For example, nine reviewers and three voters on each of two batches make 15 planned jobs. Retries add no jobs. A clean review has no batches. To count reviewer jobs alone, use `agents`. A voter must return one verdict with a reason for every finding in its batch. An explicit uncertain vote counts as a response. A missing vote leaves the review incomplete. A profiled swarm with incomplete coverage exits unsuccessfully even on a repeat attempt.

## Concurrency and deadlines

For an endpoint that permits five concurrent requests, a starting configuration is

```sh
export RB_CONFIG_SWARM=on
export RB_CONFIG_PROFILE=economy
export RB_CONFIG_SWARM_CONCURRENCY=5
export RB_CONFIG_PROVIDER_CONCURRENCY=5
```

`RB_CONFIG_SWARM_CONCURRENCY` sets the job pool and global request limit. A profiled run uses the available `RB_CONFIG_TIME_BUDGET` by default. `RB_CONFIG_SWARM_TARGET` still sets the desired fast pace. Use `RB_CONFIG_SWARM_LIMIT` to impose a shorter hard limit. Setting the target to zero selects the normal pace. The swarm reserves time for verification and divides each phase's remaining time among the waves of queued jobs. Scheduler waits count against the deadline. Increase the budget when rate limits and queue waits leave jobs incomplete.

`RB_CONFIG_SWARM_HEDGE=on` or `off` overrides the profile. Normal pace defaults to off. When enabled, a slow call can trigger one speculative request within the original deadline. Once one succeeds, the other receives a cancellation signal. An endpoint may still bill both requests.

Use the [offline benchmark](efficiency.md) to check request counts and prefix reuse before a live comparison. Measure actual token usage and finding quality on matched runs before choosing a profile for regular use.
