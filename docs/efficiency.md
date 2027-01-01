# Measuring inference efficiency

A useful saving preserves who reviews the change, which evidence they receive
and how their findings are checked. Keep the model, effort, task list, copy
count, rich context, verifier and voting policy fixed for comparisons. Keep
run output and labels in the ignored `runs/` directory.

## Implementation plan

| Phase | Work | Check before rollout |
|---|---|---|
| 0 | Trace inference and pin an upstream comparison point | Reproduce the same measurements with both sides at upstream |
| 1 | Move deterministic shared context ahead of each task | Compare common prefixes per chunk and for whole-change reviewers |
| 2 | Distinguish completed clean work from missing evidence, bound retries and cancel redundant calls | Exercise malformed, incomplete, slow and failed calls, preserve independent votes |
| 3 | Index evidence by revision, path and line range | Keep all original hunks, unique lines, provenance and both revisions |
| 4 | Schedule by provider, model and shared prefix | Test concurrent reviews under a five-request limit and rate limits |
| 5 | Version review state and invalidate affected dependencies | Compare repeat reviews and fixes with forced full runs, keep skipping experimental |
| 6 | Account for every request, including losing attempts | Reconcile tokens and charges with provider data, retain unknowns |
| 7 | Expose opt-in profiles and reporting in the runner | Test compatibility, explicit model selection and rollback |
| 8 | Compare pinned inputs offline, then use bounded matched live runs | Audit high-severity misses, false positives, coverage, verifier agreement, cost and failures |

The checks are release criteria. A local simulation alone cannot establish
equivalent review quality or provider savings.

## Request lifecycle at upstream `d0302b8`

- The local wrapper resolves credentials and the engine. On login failures it
  can retry with another credential. A configured swarm fallback can probe up
  to four API candidates and start the reviewer again for each failed run.
  Earlier attempts and probes can incur cost outside the final findings file.
- `src/main.ts` selects the normal reviewer, swarm or naive path. A recheck
  can run a separate fix assessment alongside the review. Claude Code can
  fall back to the API for a failed pass if time and turns remain. The model
  tool loop in `src/agent.ts` appends replies and tool results and resends the
  conversation. It can request a final submission after an error or retry
  without forced tool choice. Each API request can itself retry after 1, 4
  and 10 seconds within the deadline.
- The normal reviewer gives each seat a fresh conversation. It can request a
  second look, retry an empty result independently or run a follow-up. It
  merges duplicates before verification. Optional passes recheck rejections,
  suggest fixes, assess project fit and weigh a merge verdict.
- The fast swarm splits by task within each chunk and also schedules
  whole-change reviewers. Each copy runs independently. The upstream user
  message puts the task ahead of rich source context. After the first
  submission the loop can ask for three more. A slow call can be duplicated
  after 10 or 24 seconds at the default target, with the loser still running.
  If more than half the jobs fail or return no findings, those jobs run
  again at normal pace. A normal job can retry in a new conversation.
- The swarm folds duplicates, then batches up to 12 proposals per verifier
  prompt with three independent voters by default. Fast verification includes
  snippets. Model-assisted merging runs only when the surviving findings
  exceed the cap and there is time. Ranking and final formatting are local.
  A failed first review can also trigger a retry by the benchmark runner.

## Offline comparison

Use Node 24 and a full local Git checkout containing the pinned revision.
Run these commands from the engine root. No key, provider, Docker image or
network connection is needed.

```sh
mkdir -p runs
node scripts/benchmark-efficiency.ts --count 6 > runs/prefix.json
node scripts/benchmark-efficiency.ts > runs/clean.json
node scripts/benchmark-efficiency.ts --scenario finding > runs/verified.json
node scripts/benchmark-efficiency.ts --profile balanced --prs-only > runs/prs.json
```

The default corpus consists of 30 first-parent changes ending at
`d0302b8df450ae90aaa2ade50bb7d1debeaf893c`. It includes 19 pull requests
and 11 other commits. The six most recent are PRs 21, 20, 19, 18, 13 and
12, in that order. Inputs include small fixes, feature additions,
configuration changes and multi-file refactors. Each diff uses its first
parent as base, the commit subject as title and no description. The harness
skips changes to `evals/cases/` and changes without a usable head hunk.
The default fixtures have no bug or cleanliness labels.

To use another local repository, pass `--repo PATH --ref SHA`. The reference
defaults to that repository's HEAD. Use a full SHA for repeatability.
`--prs-only` recognizes merge subjects beginning with `Merge pull request #N`
and squash subjects ending with `(#N)`. The result records the actual number
available up to `--count` (1–50). Only the pinned engine and the current
local engine are imported. Temporary local clones supply the same source
trees, base rules and diffs to both. Keep custom corpus results private.

The harness invokes each engine's real swarm with a stand-in chat function.
It uses the human-mode fast defaults, rich context, all default tasks and
one copy. The candidate profile defaults to `economy`. Both sides receive a
structured checklist per task and a `submit_review` tool call. The `clean`
scenario always supplies an empty list, even if the code contains defects.
The `finding` scenario injects one synthetic issue and requires three distinct
votes to reach the final result. The run fails if reviewer identities differ,
coverage is incomplete or the simulated verification fails.

### Reading the JSON

- `initialBytes` counts each reviewer's first user message once in UTF-8.
  Group by chunk, with a separate group for whole-change reviewers.
  `prefixBytes` is the longest byte-for-byte common prefix within a group.
- `commonShare` weights the prefix by every member of each group and divides
  the sum by total initial bytes. `reusableShare` excludes the first reviewer
  of each cold group from the numerator. Identical warm repeats could reuse
  more, subject to provider retention, routing and cache block boundaries.
- `inputBytes` counts serialized messages and tools on every call, including
  later turns, fresh conversations and verification. `outputBytes` counts
  simulated tool argument bytes. Both are byte measurements. Model
  tokenization, reasoning, latency, cache hits and charges require live data.
- `scheduled` and `completed` count distinct reviewer jobs. `retries` counts
  fresh conversations after the first. `independentVotes` counts distinct
  voters per proposal with a nonempty verdict. Offline coverage measures
  execution of the requested jobs. It cannot measure inspection quality.

## Comparing recorded reviews

```sh
node scripts/benchmark-efficiency.ts --compare runs/before runs/after \
  --labels runs/labels.json > runs/comparison.json
```

Supply a wrapper run directory with `run.json` and `out/`, or a directory
containing the engine's `findings.json` directly. The comparison checks
repository and revisions, and checks reviewer and verifier models when
recorded. Match all other settings manually. It reads optional `swarm.json`
and `inference.json` from the output directory. A missing metric stays
`null`. Legacy aggregate zero token counts are ambiguous, and a legacy
multi-attempt final result cannot describe every attempt's usage.

Optional labels use the following form. Each side lists the independently
adjudicated match for each finding in output order. Use `null` for a false
positive or duplicate. Give each expected defect a unique ID, including
defects both reviews missed. A clean example has an empty `expected` list.

```json
{
  "expected": [
    { "id": "A", "severity": "high" },
    { "id": "B", "severity": "medium" }
  ],
  "original": ["A", null],
  "candidate": ["B", "A"]
}
```

Without labels, recall and false positives remain unknown. A zero denominator
also gives `null`. Vote agreement compares decisive verifier ballots with
manual labels on published findings only. Inspect rejected proposals
separately to assess false rejections. Keep failures in the denominator when
reporting failure rate and report missing coverage separately.

For a live study, pair each baseline and candidate by checkout, model,
provider and review settings. Include adjudicated clean changes, prior bugs,
fixes and their preceding versions. Alternate run order, distinguish cold
from warm repeats and record concurrent load. Keep rate-limit, timeout and
provider-outage tests local. Set a budget before launching live reviews.
Aggregate cache hit rate as total cached input divided by total input for
runs with complete usage, and report how many runs had unknown counters.
Investigate every missed high-severity issue and compare independent votes,
false positives, coverage and failures before changing any defaults.
