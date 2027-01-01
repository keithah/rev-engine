# Inference attempts and costs

To measure an existing run without selecting a profile, set
`RB_INFERENCE_OUT=runs/example/inference.json`. The engine writes that file and
`inference.csv` in the same directory, then prints a short summary. Give each
invocation a separate output directory. Review profiles, pricing, and API failover
also enable reporting, defaulting to `inference.json` beside `RB_OUT`. Leave all
four unset for the original outputs alone.

Reports include failed runs. A configuration error before inference, a force-kill,
or a filesystem error can prevent a report. The existing findings file keeps its
original usage fields. Use the inference report to include failed HTTP attempts.
Keep the reports private. They contain endpoint origins, caller labels, and model
names. They exclude credentials, prompts, tool output, and provider error text.
Separately requested transcripts contain the conversation, including any reasoning
the provider requires on the next tool turn.

## Reading a report

The version 1 JSON report includes `summary`, `attempts`, `byCaller`, `byPhase`,
`byProvider`, `byModel`, `fallback`, and `allowances`. Each CSV row corresponds to
one attempt. A request number groups the HTTP attempts for a single call. Each
hedge makes its own call. A Claude Code row covers one CLI invocation, which may
include multiple turns. The CLI's final usage replaces its streamed observations.
When interrupted, only the usage observed so far is available.

- Missing measurements are `null` in JSON and empty in CSV. A total is unknown
  if any contributing attempt lacks the measurement. The `observed` subtotals
  sum available values and can omit billed usage.
- Input includes cache reads and writes. Uncached input includes writes. Output
  includes reasoning. The cache hit rate divides total cached input by total input.
  For example, 50 hits in 100 tokens and 900 hits in 900 tokens give 95% overall.
- For DeepSeek responses the engine accepts `prompt_cache_hit_tokens` and
  `prompt_cache_miss_tokens`. When both are present their sum can supply
  a missing input total. If they disagree with a reported total, the cache
  split stays unknown. On a proxy, check which counters survive forwarding.
- `latencyMs` measures a dispatched attempt including scheduler queue time
  (`queueMs`). `requestLatencyMs` also includes previous attempts, retry backoff
  and local circuit cooldowns. Summary latency covers the run.
  Output speed uses elapsed service time excluding the queue, including prompt
  processing. These requests do not stream tokens. `ttftMs` requires a provider
  to return `ttft_ms` or `time_to_first_token_ms` in the response or usage.
- `wasted` counts failed, timed-out, cancelled, and interrupted attempts. A Claude
  Code investigation stopped before its result records `context_limit` when
  the conversation reaches the size limit, `timeout` when the timer fires, or
  `cancelled` when the caller aborts. A subsequent wrap-up has its own row.
  A provider may still bill for generated tokens after cancellation. Requests
  cancelled before network dispatch consume no HTTP attempt.
- `coverage` records completed and planned jobs when the review supplies both.
  A confirmed finding needs a strict majority of affirmative checks among the
  votes cast for that reported finding. The cost per confirmed finding uses a
  complete reported cost, otherwise a complete estimate. It stays unknown without
  a positive confirmation count and a complete cost.

## Prices and allowance

Set `RB_CONFIG_PRICING` to a JSON object. Each key is a model name or an origin
followed by the model name, separated by a slash. The origin-specific entry
wins. These synthetic numbers illustrate the units.

```json
{
  "example/model": { "input": 1, "cached": 0.2, "output": 4 },
  "https://provider.example/example/model": {
    "input": 2, "cached": 0.5, "output": 8, "write": 3, "allowance": 1000000
  }
}
```

Rates are USD per million tokens. Writes use the regular input rate unless a
different rate is supplied. A distinct write rate requires a reported write
count to compute the estimate. `actualUsd` uses the provider's reported cost.
Claude Code reports API list prices, recorded as estimates. A subscription can
cover these calls without a separate charge.

The optional allowance is a starting token balance for this run. Consumption
uses input plus output once per token across all attempts matching that price
entry. The report shows remaining tokens and overage separately. Estimates
remain at list prices. No balance is persisted between runs.

## Retries and alternate endpoints

A call gets at most four HTTP attempts including alternatives. A profile or
configured API failover enables exponential backoff with jitter and a circuit
breaker per endpoint origin for the run. HTTP 429 pauses new calls to that
origin. Three consecutive transient failures pause it for at least 15 seconds.
A single probe checks recovery. `Retry-After` may extend a pause. The caller's
deadline includes queue and retry time. A network attempt has its own timer
when the caller supplies one. Cancelling a call also stops queue waits and
backoff.

For chat completions, an operator can supply `REV_ENGINE_API_FALLBACKS` through
a secret environment variable. Its value is a JSON array of up to three objects
with `base_url`, `api_key`, and `model` strings. Keep it out of recorded settings,
command lines, and repository files. Only use endpoints authorized to receive
the full conversation, including code, tool results, and reasoning history.
HTTPS is required outside loopback.

A transient provider failure can send the affected call to an alternate that
names the exact same model. The [scheduler](scheduling.md) can also move an
unsent call to another authorized origin if it observes a cooldown while the
call waits. This includes cooldowns shared across processes. In that case the
first HTTP attempt can have `fallback: true`. The wait carries over in `queueMs`
and the original deadline still applies. The skipped origin consumes no rate
reservation or attempt.

Completed jobs remain intact. Neither redirect
targets nor endpoints for other models are eligible. Standard reasoning effort
is retained. Endpoint-specific extra fields, including custom routing and
reasoning options, stay on their original endpoint. Enable alternatives only
when their standard settings meet the same review requirements. The existing
Claude Code fallback uses its separate configuration.
