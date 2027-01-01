# Reviewer prompts and source evidence

The swarm gives reviewers of one chunk the same opening. The system message
and tool definitions are stable. The first user message starts with the
project rules at base, pull request information and changed files. The scope,
diff hunks, source, dependencies and tests come next. Each reviewer gets its
own responsibilities, turn budget and timing instructions at the end.
Whole-change reviewers share the diff before their tasks.

Untrusted blocks use the first numbered delimiter absent from the material
inside them. Paths in the evidence are repository relative. No clock time,
workspace directory or random identifier is added to the shared opening.
The provider decides whether to cache a prefix. Common bytes measure an
opportunity for reuse, and billed cached tokens measure what was reused.

## Source windows

Set `RB_CONFIG_PROFILE` to `balanced`, `economy` or `maximum-quality` to
enable the evidence index. With the profile unset the swarm keeps separate
source sections and returns full tool results. Prompt ordering applies to
both modes. Rich context remains the default. Existing source selection
limits and the setting for additional verifier symbol searches still apply.

Each chunk and one-turn verifier batch gets its own in-memory index.
The key includes the repository, revision side and SHA, file path and
one-based line number. The reviewer sees every selected line once per
revision, with the originating ranges for the changed file, callers,
definitions, tests, mentions or findings. A gap between ranges stays a gap.
Conflicting versions of a line are both retained. The diff hunks stay
verbatim in separate sections so the model can distinguish edits from
surrounding source.

The API tool loop starts a fresh history for each conversation. This includes
independent copies and reviews retried from scratch. A file read still goes
through checkout and size checks. If consecutive lines exactly match complete
source already in that conversation, the tool can point to the revision,
path and range when the reference is shorter. New lines retain their text
and numbers. Read records cover the original ranges. A clipped line or
search excerpt never substitutes for a complete line. Repeated diff reads
use their own line numbers, separate from file reads. Earlier messages are
left intact. The index stores no model responses or verdicts.

## Offline checks

Run `node --test tests/evidence.test.ts tests/swarm.test.ts` on Node 24.
These tests measure shared bytes for synthetic source, exercise overlapping
ranges and tool reads, and check that independent verifier votes receive
the complete evidence for multiple findings. They do not estimate live
provider savings or review quality.
