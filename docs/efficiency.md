# Inference efficiency

A useful saving preserves who reviews the change, which evidence they receive
and how their findings are checked. Keep the model, effort, task list, copy
count, rich context, verifier and voting policy fixed for comparisons. Keep
run output and labels in the ignored `runs/` directory.

The fork supports an [isolated CLI installation](#try-the-pinned-engine)
and an [offline comparison](#offline-comparison) that needs no API key.
The [measured results](#offline-results) cover prompt bytes and simulated
requests. Live cost and review quality remain open questions.

## Try the pinned engine

Use Git, Python 3 and Node 24. From the branch to review, clone the matching
[CLI](https://github.com/keithah/rev-engine-cli) into a new directory.
The installer fetches the exact fork commit named by `ENGINE_PIN` into
`$REV_ENGINE_CACHE/engines/<commit>`, normally under `~/.cache/rev-engine`.
It leaves the existing engine checkout, shell configuration and CLI in place.

```sh
trial="$HOME/.local/share/rev-engine-cli-trial"
git clone --branch feature/inference-efficiency \
  https://github.com/keithah/rev-engine-cli.git "$trial"
review="$trial/bin/rev-engine"
"$review" install-engine
```

Supply an authorized endpoint and key through `RB_MODEL_BASE_URL` and
`MODEL_API_KEY` in the process environment or use the CLI's existing
credential configuration. Use the exact model ID your endpoint accepts.
The example assumes a five-request limit and a DeepSeek V4.1 Flash endpoint.
Check the base, head, model and destination in a dry run first.

```sh
model=deepseek/deepseek-v4.1-flash
"$review" --pinned-engine branch --repo . --engine api --swarm \
  --model "$model" --profile balanced --swarm-concurrency 5 \
  --token-report --cost-report --dry-run
```

Removing `--dry-run` starts a review and can incur charges. Start with a
spending limit and a full balanced run against a previously reviewed commit.
Compare findings and votes with the original review. To try conditional
second looks and cache-aware scheduling together, run the following on
the same commit. To measure scheduling separately, repeat the economy
command with and without `--cache-aware`.

```sh
"$review" --pinned-engine branch --repo . --engine api --swarm \
  --model "$model" --profile economy --swarm-concurrency 5 \
  --provider-concurrency 5 --cache-aware --token-report --cost-report
```

- **Review policy.** [Balanced and maximum-quality](swarm-efficiency.md)
  retain the fast swarm's additional looks and slow-call hedges. Economy
  defaults to `--swarm-hedge off`. Each profile checks evidence and
  coverage, keeps independent votes and uses the existing merge rules.
  A checklist can cite head lines and diff lines shown to that reviewer,
  including its own file reads, search hits and diff reads. File listings,
  base-only reads and another reviewer's reads cannot establish head coverage.
  Leave profiles unset for the original completion policy. Shared prompt
  ordering and cancellation of losing hedges also apply without a profile.
- **Limits.** Match `--rpm` and `--tpm` to the endpoint's quotas if known.
  Use the same private [scheduler directory](scheduling.md) and limits
  across concurrent CLI runs. The CLI uses its cache by default for profiles.
  Watch queue times and incomplete jobs, especially through a shared proxy.
  Increase the time budget when needed. Cache-aware scheduling waits for
  real work to finish and may increase latency.
- **Routing.** Keep API alternatives off until every destination is approved
  to receive the code. The CLI's `--api-fallback same-model` allows
  [per-call failover](inference.md#retries-and-alternate-endpoints) on chat
  endpoints. To keep Claude Code first, use the CLI's separate
  `--swarm-fallback-profile` option for the API swarm after credential
  exhaustion.
- **Repeat reviews.** Leave [incremental review](incremental.md) off for
  initial comparisons. Test `--incremental` against `--incremental --full-review`
  on the same fixes. The latter forces a separate full review. Count matching
  simultaneous invocations that share a run directory only once.
- **Reports.** Review `out/inference.json` and `out/inference.csv` in each
  private CLI run directory. See [accounting](inference.md) for prices,
  allowances and missing usage, and [settings](SETTINGS.md#inference-efficiency)
  for running the engine directly.

### Roll back

Return to the original CLI command and checkout. If retaining the new CLI,
omit `--pinned-engine` and remove the trial options and any corresponding
environment overrides. Restore any prior `REV_ENGINE_HOME`. To select an
older tested pin, use its matching CLI revision and rerun `install-engine`.
Each pin has its own checkout. No live service or credential changes are
needed. Keep trial reports and state private.

### Synchronize upstream

Leave the pinned checkout detached and unmodified. In a separate full
checkout of the fork, start from the branch carrying the optimizations.
Add the upstream remote once. Merge on a new integration branch to avoid
rewriting any published commits.

```sh
git remote add upstream https://github.com/laude-institute/rev-engine.git
git fetch upstream main
git switch -c sync/inference-efficiency
git merge --no-ff --no-commit upstream/main
```

Resolve any conflicts, check the [behavior and measurement plan](#implementation-plan)
and run `npm run check` before committing. For changes to prompts, the tool
loop or the image, run the [ReviewBench smoke test](REVIEWBENCH.md)
with `scripts/local-run.sh smoke --pr 0` as well.
Repeat the offline comparison against the original baseline. Record new
baselines separately so the two comparisons remain distinguishable. After
review and publication, update the CLI's `ENGINE_PIN` to the full commit SHA,
run `python3 -B -m unittest discover -s tests` in that checkout and verify
the new pin with `install-engine` and a dry run.

## Implementation plan

| Phase | Implementation | Check before rollout |
|---|---|---|
| 0 | [Upstream lifecycle](#request-lifecycle-at-upstream-d0302b8) and pinned comparison | Hold inputs and settings constant |
| 1 | [Shared prompt prefixes](evidence.md) | Compare common prefixes per chunk and for whole-change reviewers |
| 2 | [Checked completion](swarm-efficiency.md), bounded retries and hedge cancellation | Exercise malformed, incomplete, slow and failed calls, preserve independent votes |
| 3 | [Evidence index](evidence.md#source-windows) | Keep all original hunks, unique lines, provenance and both revisions |
| 4 | [Provider limits and scheduling](scheduling.md) | Test concurrent reviews under a five-request limit and rate limits |
| 5 | [Experimental review state](incremental.md) | Compare repeat reviews and fixes with forced full runs, keep skipping experimental |
| 6 | [Attempt accounting](inference.md) | Reconcile tokens and charges with provider data, retain unknowns |
| 7 | [Optional pinned CLI](#try-the-pinned-engine) | Test compatibility, explicit model selection and rollback |
| 8 | [Offline results](#offline-results) and [paired evaluation](#comparing-recorded-reviews) | Pending live checks of recall, false positives, coverage, verifier agreement, cost and failures |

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
node scripts/benchmark-efficiency.ts --profile unprofiled --count 6 --prs-only \
  > runs/unprofiled.json
node scripts/benchmark-efficiency.ts --count 6 > runs/prefix.json
node scripts/benchmark-efficiency.ts > runs/clean.json
node scripts/benchmark-efficiency.ts --count 6 --profile balanced > runs/balanced.json
node scripts/benchmark-efficiency.ts --count 6 --profile maximum-quality \
  --scenario finding > runs/verified.json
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

The external sample uses 30 PRs from Express. To reproduce it with an
existing checkout containing the commit and its history, set
`EXPRESS_REPO` to that checkout. To prepare the sample from scratch, these
optional Git commands need network access once.

```sh
EXPRESS_REPO=runs/express
ref=2b40687138943154feb41dbf378b3c795db54c72
git init "$EXPRESS_REPO"
git -C "$EXPRESS_REPO" fetch --depth=110 https://github.com/expressjs/express.git "$ref"
git -C "$EXPRESS_REPO" checkout --detach FETCH_HEAD
```

The comparison itself runs offline.

```sh
node scripts/benchmark-efficiency.ts --repo "$EXPRESS_REPO" \
  --ref 2b40687138943154feb41dbf378b3c795db54c72 \
  --prs-only --scenario finding > runs/express.json
```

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

## Offline results

The table compares upstream `d0302b8` with candidate `f8c5594`. Each pair
shows upstream → candidate. Jobs and votes are equal on both sides. The
six-PR sample is a subset of the 30 engine changes. Rows overlap and should
be read separately.

| Sample | Profile and scripted result | Calls | Reviewer retries | Completed jobs | Votes |
|---|---|---:|---:|---:|---:|
| 6 engine PRs | Economy, clean | 410 → 82 | 82 → 0 | 82/82 | 0 |
| 6 engine PRs | Balanced, clean | 410 → 328 | 82 → 0 | 82/82 | 0 |
| 6 engine PRs | Maximum-quality, finding | 422 → 346 | 76 → 0 | 82/82 | 18 |
| 30 engine changes | Economy, clean | 1,910 → 382 | 382 → 0 | 382/382 | 0 |
| 30 Express PRs | Economy, finding | 1,890 → 456 | 336 → 0 | 366/366 | 90 |

| Sample | Profile and scripted result | Reusable initial bytes | Input bytes | Output bytes |
|---|---|---:|---:|---:|
| 6 engine PRs | Economy, clean | 5.14% → 74.11% | 54,103,047 → 9,863,841 | 222,370 → 44,474 |
| 6 engine PRs | Balanced, clean | 5.14% → 74.11% | 54,103,047 → 39,985,920 | 222,370 → 177,896 |
| 6 engine PRs | Maximum-quality, finding | 5.14% → 74.11% | 54,705,910 → 40,949,016 | 222,083 → 181,138 |
| 30 engine changes | Economy, clean | 6.92% → 73.38% | 190,438,694 → 35,326,908 | 1,062,365 → 212,473 |
| 30 Express PRs | Economy, finding | 5.12% → 71.04% | 100,107,154 → 20,625,188 | 1,038,429 → 224,519 |

On the six engine PRs, the upstream figure exceeds the earlier 1–3%
estimate. This test measures 19 groups and excludes one initial prefix per
cold group. Before that deduction the common share was 6.69% → 97.73%.
The candidate's reusable share falls within the earlier 72–75% estimate.
The comparison includes both prompt reordering and evidence indexing.

To separate the shared prompt changes from the profile features, the
benchmark's `--profile unprofiled` option leaves `RB_CONFIG_PROFILE` unset
for both engines. It is available only in the offline harness. Both sides
receive the same scripted checklists, with no added coverage instructions
or evidence indexing. This measures ordering and delimiter changes together.

On the same six PRs and 19 groups, upstream `d0302b8` and the unprofiled
engine at `701aa50` each completed 82/82 jobs, retried all 82 and made
410 calls. Common share rose from 6.69% to 98.43%. After charging the
first reviewer in each group, reusable bytes rose from 498,089 of
9,692,233 (5.14%) to 7,240,145 of 9,710,253 (74.56%). Total serialized
input grew slightly from 54,103,047 to 54,198,027 bytes. Output stayed
at 222,370 bytes. Greater prefix overlap alone does not establish a
reduction in billed tokens.

On Express, economy sent 79.40% fewer serialized input bytes. Each side
checked all 30 injected proposals with three voters each. A separate
container smoke run on PR 0 counted 85 upstream and 17 economy HTTP calls
against a local fixture returning complete, clean checklists.

### Replay with reviewer-specific citations

The current harness cites each chunk's own hunk on both engines. When the
checkout has no readable line there, the checklist cites the raw diff line.
Global reviewers call `read_diff` when the full diff is too large for their
prompt. The `finding` scenario skips changes without a readable head line
for the synthetic issue.
Compared with the pinned runs above, these reads add calls on two engine
changes and one Express PR. Different citation lengths affect output bytes
and the size of later turns. Initial prefix shares, completed jobs, reviewer
retries and vote counts stayed the same.

| Sample | Profile and scripted result | Calls | Input bytes | Output bytes |
|---|---|---:|---:|---:|
| 6 engine PRs | Unprofiled, clean | 410 → 410 | 54,114,531 → 54,209,511 | 231,940 → 231,940 |
| 6 engine PRs | Economy, clean | 410 → 82 | 54,114,531 → 9,863,841 | 231,940 → 46,388 |
| 6 engine PRs | Balanced, clean | 410 → 328 | 54,114,531 → 39,997,404 | 231,940 → 185,552 |
| 6 engine PRs | Maximum-quality, finding | 422 → 346 | 54,717,394 → 40,960,500 | 231,653 → 188,794 |
| 30 engine changes | Economy, clean | 1,930 → 392 | 190,948,053 → 35,546,425 | 1,098,530 → 219,898 |
| 30 Express PRs | Economy, finding | 1,899 → 461 | 100,350,964 → 20,757,424 | 1,044,236 → 225,786 |

The stand-in answers immediately and always supplies a complete checklist
on its first submission. This favors economy, which can stop at the first
complete answer. Live reviewers can require more turns and encounter
timeouts, cache evictions, rate limits and failed attempts. These runs
establish neither the token reduction nor the cache hit rate on a provider.
Actual charges, latency, provider failure rate, high-severity recall, overall
recall, false positives and independent verifier accuracy remain unmeasured.

## Comparing recorded reviews

```sh
node scripts/benchmark-efficiency.ts --compare runs/before runs/after \
  --labels runs/labels.json > runs/comparison.json
```

Supply a wrapper run directory with `run.json` and `out/`, or a directory
containing the engine's `findings.json` directly. The comparison checks
repository and revisions, and checks reviewer and verifier models when
recorded. Match all other settings manually. It reads optional `swarm.json`
and `inference.json` from the output directory, preferring the CLI's
aggregate `meta.inference` when present. A missing metric stays `null`.
Legacy aggregate zero token counts are ambiguous, and a legacy multi-attempt
final result cannot describe every attempt's usage.

`coverage` describes reviewer jobs and votes from a successful swarm trace.
`reviewCoverage` reports the engine's completed and planned work, including
verification ballots. Failed CLI reviews can report partial `reviewCoverage`
even when findings and trace metrics are unavailable.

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
