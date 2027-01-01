# Experimental incremental swarm reviews

Incremental review is off by default. Use `--incremental` with the CLI for repeated reviews of a branch or PR. Use `--full-review` to force a fresh review. For a direct engine run, add these settings to the normal API and checkout inputs.

```sh
export RB_CONFIG_SWARM=on
export RB_CONFIG_PROFILE=balanced
export RB_CONFIG_INCREMENTAL=on
export RB_STATE_DIR="$HOME/.cache/rev-engine/example-project/pr-42"
```

Give each repository and branch or PR its own private directory outside the checkout. The CLI selects this scope. Set `RB_CONFIG_FULL_REVIEW=on` to bypass both reading and writing incremental state, including prepared searches. Leave incremental mode off for ordinary runs until matched full reviews establish comparable quality on your workload.

## What runs again

Every selected whole-change reviewer runs on every invocation. All proposals go through the ordinary merge, independent verification, prior-decision checks, ranking and reporting. The swarm requires a [checked profile](swarm-efficiency.md), rich context, the `together` integration task, verification enabled and at least two votes to use state. If these requirements are unmet, the configured workload runs in full.

A completed chunk job may resume only for its original task and copy. The engine rebuilds the prompt and checks its exact digest, including tools and system instructions. It revalidates the original checklist and findings against real lines in the current checkout. The checklist must cite full head lines shown in the original context. A diff-only citation, missing rich evidence, extra tool read, correction, second conversation, hedge or shortened sequence of second looks makes a job ineligible. A balanced fast reviewer must have completed all four submissions. Failed or incomplete reviews never replace complete state.

The only reusable source preparation is the list of locations for caller and definition searches. This requires the same tree and query. The engine reads the excerpts from the current checkout and rebuilds the evidence index. A failed or partial search cannot seed the next review.

## Invalidation

The engine checks the base, head, unique merge base, Git index, paths, modes and actual file bytes. A matching head SHA alone never establishes coverage. Changes to the repository or PR identity, intent, shared changed-file section, base instructions, prior decisions, engine or prompt sources, model, endpoint or effective review configuration invalidate the previous work. An altered patch for the same tree also invalidates it.

For most projects, **any checkout change invalidates all chunk jobs**. Reuse after a fix is deliberately narrow. It requires separate ES module packages with `"type": "module"` in their own manifests. Source files and tests must have known package owners and explicit, resolvable relative imports. The scanner also accepts Node's test and assertion modules. It treats the following as dependencies.

- Every file in the same package, including tests, and every package linked through imports in either direction, transitively.
- All source files selected as evidence, all checklist citations and all proposed finding locations.
- Global inputs including file layout, configuration, metadata and the import graph. A change to any of these invalidates all packages.

Unrecognized files, unresolved modules, dynamic imports and detected ambient access fall back to the entire tree. This scanner is conservative and cannot establish semantic isolation for every JavaScript feature or convention. Use a full review for projects with implicit dependencies. Prompt changes can invalidate an otherwise independent job, for example when a fix shifts the line ranges in the shared file list.

## State and diagnostics

The engine creates a directory with mode `0700` and writes `review-v1.json` by atomic rename. The snapshot and local authentication key `.key` use mode `0600`. Existing permissions are left alone. Signed state includes revision identifiers, file, chunk and dependency fingerprints, model and configuration digests, checklist evidence, proposals, verification outcomes and prior decision labels. The snapshot excludes API credentials, transcripts and raw source windows. Findings and checklist text can quote private code. Keep both files private, out of version control and away from CI artifacts. Delete the directory to clear state.

An inaccessible directory, symlink, unsafe permissions, corrupt state or incomplete Git snapshot results in fresh work. The snapshot requires a clean checkout, including ignored files, regular tracked files, simple paths, at most 10,000 files and 64 MB of file content. The state file is limited to 8 MB. If the checkout or patch changes during reuse the review fails. Run again on a stable checkout.

Inspect `swarm.json` for `incremental.prepared` (reused search indexes), `incremental.reused` (resumed jobs) and `incremental.saved`. Resumed jobs have `agents[].reused` set to true and zero new attempts. Coverage includes validated prior jobs. Inference accounting measures calls actually made during the current run. Compare a repeated run with a forced full run for missing or new findings, independent votes, coverage and token costs before relying on savings.
