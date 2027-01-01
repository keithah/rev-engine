# Scheduling model requests

The OpenAI-compatible transport can limit concurrent attempts and smooth bursts
across reviews. Scheduling is opt-in. Each reviewer still makes its own calls,
including when several reviewers share a prompt prefix.

For an endpoint with five concurrent slots, start with these settings in the
environment of each reviewer process.

```sh
export RB_CONFIG_SWARM_CONCURRENCY=5
export RB_CONFIG_PROVIDER_CONCURRENCY=5
export RB_CONFIG_CACHE_AWARE=on
export RB_SCHEDULER_DIR="$HOME/.cache/rev-engine/scheduler"
```

| Setting | Effect |
|---|---|
| `RB_CONFIG_SWARM_CONCURRENCY` | Limit simultaneous HTTP attempts across all providers. The swarm also uses this setting for job concurrency. |
| `RB_CONFIG_PROVIDER_CONCURRENCY` | Limit simultaneous attempts on each origin. |
| `RB_CONFIG_RPM` | Limit request starts on each origin in a rolling minute. |
| `RB_CONFIG_TPM` | Limit estimated tokens reserved on each origin in a rolling minute. |
| `RB_CONFIG_PROVIDER_LIMITS` | Override individual provider limits by exact URL origin. |
| `RB_CONFIG_CACHE_AWARE` | Set to `on` to start one reviewer first for each shared prefix. Defaults to `off`. |
| `RB_SCHEDULER_DIR` | Share scheduling across local processes. Leave unset for in-memory scheduling within a process. |

Limits are positive integers and unset limits are uncapped. For example, to
give two providers different limits while inheriting any other defaults, set

```sh
export RB_CONFIG_PROVIDER_LIMITS='{"https://one.example":{"concurrency":5,"rpm":30,"tpm":800000},"https://two.example":{"concurrency":12}}'
```

Use the origin including any nondefault port. Omit API paths, credentials and
trailing slashes. Models and API keys on one origin share its limits. The
transport reserves estimated input plus the 16,000-token output allowance.
Size TPM for the largest single request. A reservation over that limit fails
before dispatch. Token estimates can differ from billed tokens. Every attempt
that starts, including a retry, hedge or fallback, retains its reservation for
one minute even if cancelled. Queue wait counts toward the caller's deadline.
Allow time for several waves of reviews and verification at low concurrency.

## Cache and queue behavior

With cache awareness on, a request with a shared prefix waits for any first
request on the same origin, model and prefix. Success releases the group for
parallel work and refreshes its one-minute warm interval. If the first request
fails, another queued request gets the turn. The leader is a real review.
The scheduler never issues a warm-up call or stores answers. Cache retention
and routing within an inference proxy remain provider decisions.

Eligible processes take turns. Within a process, earlier requests go first
with a two-second advantage for verification, merge and recheck work, one
second for whole-change reviewers and half a second for a warm prefix. These
bounded advantages allow older work to advance. A throttled origin leaves
other origins available.

HTTP 429, HTTP 503 and positive retry delays pause the affected origin for
the requested delay, or one second when absent. The scheduler halves active
concurrency for that origin, with a minimum of one. Each subsequent success
after the pause restores one slot up to the configured caps. The temporary
limit expires one minute after the pause. When the transport can reroute,
a queued request can leave a cooling origin without a rate charge there.

## Sharing state safely

Use the same private directory and limits across invocations on the same
machine and in the same process ID namespace. Choose a local filesystem
outside any reviewed checkout. The scheduler creates the directory with mode
`0700` and the state file with `0600` and checks ownership and permissions on
POSIX. Share a directory only among processes that should share a quota.

Shared mode uses Node 24's built-in SQLite support, which may print an
experimental feature warning. Short transactions protect changes to queue
metadata, process IDs, hashed origin and prefix identifiers, reservations and
cooldowns. The database contains no credentials, prompts or responses. When
a process exits unexpectedly the next scheduling pass reclaims its active
slots while preserving rate reservations. To reset state, stop all processes
using the directory and let the last rate window and any cooldowns expire
before removing the scheduler database.
