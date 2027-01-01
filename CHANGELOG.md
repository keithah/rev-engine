# Changelog

## Unreleased

- Fixed conflicting fast review instructions for checked profiles. Reviewers
  can read before submitting and receive corrections for specific steps.
  Short citation ranges and lists require evidence for every line.

- Moved shared rules, change details and source ahead of reviewer tasks in
  swarm prompts. Each reviewer still reasons independently.
- Added opt-in [swarm profiles](docs/swarm-efficiency.md) with
  [source deduplication](docs/evidence.md) and checks for completed reviews
  and verifier votes. Economy makes further investigation conditional and
  turns speculative requests off by default. Incomplete coverage fails a
  profiled swarm, including on repeat attempts.
- Added [request scheduling](docs/scheduling.md) with shared local limits,
  cache-aware ordering and backpressure. Slow duplicate requests receive a
  cancellation signal once one succeeds. Optional same-model chat failover
  retries the affected call at an authorized endpoint.
- Added [inference reports](docs/inference.md) in JSON and CSV, including
  failed attempts, cache counters, provider charges and estimates. The
  existing findings format remains available.
- Added experimental [incremental review](docs/incremental.md) and a forced
  full-review option. Incremental review is off by default.
- Added an offline inference benchmark comparing the current swarm with
  upstream `d0302b8` on identical local Git changes, including a six-PR
  prefix measurement and a simulated three-voter verification pass.
- Added paired comparison of recorded runs with optional manual labels for
  recall, false positives and agreement with verifier votes. See the
  [efficiency plan and measurement guide](docs/efficiency.md).
