// Per-run accounting. No request bodies, headers, provider error messages or checkout data.
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, parse, resolve } from "node:path";

type Amount = number | null;
interface Usage {
  inputTokens: Amount;
  cachedTokens: Amount;
  uncachedTokens: Amount;
  cacheWriteTokens: Amount;
  outputTokens: Amount;
  reasoningTokens: Amount;
  actualUsd: Amount;
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const number = (value: unknown): Amount => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const tokens = (value: unknown): Amount => Number.isSafeInteger(value) ? number(value) : null;

/** Chat, Responses and DeepSeek all include cache hits in input and reasoning in output.
 * Claude Code instead gives disjoint input, cache reads and cache writes. */
export function normalizeUsage(raw: unknown, claude = false): Usage {
  const usage = object(raw);
  const input = object(usage.prompt_tokens_details ?? usage.input_tokens_details);
  const output = object(usage.completion_tokens_details ?? usage.output_tokens_details);
  let inputTokens = tokens(usage.prompt_tokens ?? usage.input_tokens);
  let cachedTokens = tokens(usage.prompt_cache_hit_tokens ?? input.cached_tokens ?? usage.cache_read_input_tokens ?? usage.cached_tokens);
  const misses = tokens(usage.prompt_cache_miss_tokens);
  let cacheWriteTokens = tokens(usage.cache_creation_input_tokens ?? input.cache_write_tokens ?? input.cache_creation_tokens ?? usage.cache_write_tokens);
  if (claude) {
    inputTokens = inputTokens === null || cachedTokens === null || cacheWriteTokens === null
      ? null : inputTokens + cachedTokens + cacheWriteTokens;
  } else if (inputTokens === null && cachedTokens !== null && misses !== null) {
    inputTokens = cachedTokens + misses;
  }
  if (inputTokens !== null && cachedTokens === null && misses !== null && misses <= inputTokens) cachedTokens = inputTokens - misses;
  if (inputTokens !== null && cachedTokens !== null && (cachedTokens > inputTokens || (misses !== null && cachedTokens + misses !== inputTokens))) {
    cachedTokens = null;
  }
  const uncachedTokens = inputTokens !== null && cachedTokens !== null ? inputTokens - cachedTokens : inputTokens === null ? misses : null;
  if (cacheWriteTokens !== null && uncachedTokens !== null && cacheWriteTokens > uncachedTokens) cacheWriteTokens = null;
  const outputTokens = tokens(usage.completion_tokens ?? usage.output_tokens);
  const reasoning = tokens(output.reasoning_tokens ?? usage.reasoning_tokens);
  const reasoningTokens = reasoning !== null && outputTokens !== null && reasoning > outputTokens ? null : reasoning;
  return { inputTokens, cachedTokens, uncachedTokens, cacheWriteTokens, outputTokens, reasoningTokens, actualUsd: number(usage.cost ?? usage.cost_usd) };
}

/** These clients do not stream. Response headers are not the first generated token. */
export function reportedTtft(payload: unknown): Amount {
  const body = object(payload);
  const usage = object(body.usage);
  return number(usage.ttft_ms ?? usage.time_to_first_token_ms ?? body.ttft_ms ?? body.time_to_first_token_ms);
}

interface Price {
  input: number;
  cached: number;
  output: number;
  write?: number;
  allowance?: number;
}

function prices(raw: string | undefined): Map<string, Price> {
  const result = new Map<string, Price>();
  if (!raw?.trim()) return result;
  const invalid = new Error("RB_CONFIG_PRICING must map model names to nonnegative input, cached, output and optional write rates and token allowances");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw invalid; }
  if (parsed !== object(parsed)) throw invalid;
  for (const [key, value] of Object.entries(object(parsed))) {
    const price = object(value);
    if (!key || [price.input, price.cached, price.output].some((rate) => number(rate) === null)
      || ("write" in price && number(price.write) === null)
      || ("allowance" in price && tokens(price.allowance) === null)
      || Object.keys(price).some((name) => !["input", "cached", "output", "write", "allowance"].includes(name))) throw invalid;
    result.set(key, price as unknown as Price);
  }
  return result;
}

function estimate(price: Price | undefined, usage: Usage): Amount {
  if (!price) return null;
  const { inputTokens, cachedTokens, uncachedTokens, cacheWriteTokens, outputTokens } = usage;
  if (inputTokens === null || outputTokens === null) return null;
  if (price.cached !== price.input && (cachedTokens === null || uncachedTokens === null)) return null;
  if (price.write !== undefined && price.write !== price.input && cacheWriteTokens === null) return null;
  // Writes are part of uncached input. Only add the difference from the regular rate.
  const cost = inputTokens * price.input + (cachedTokens ?? 0) * (price.cached - price.input)
    + (cacheWriteTokens ?? 0) * ((price.write ?? price.input) - price.input) + outputTokens * price.output;
  return cost / 1_000_000;
}

interface Request {
  request: number;
  attempt: number;
  caller: string;
  phase: string;
  provider: string;
  model: string;
  hedged: boolean;
  fallback: boolean;
  queueMs: number;
}
interface Attempt extends Request, Usage {
  status: "success" | "failed" | "timeout" | "cancelled" | "context_limit";
  httpStatus: Amount;
  latencyMs: number;
  requestLatencyMs: number;
  ttftMs: Amount;
  outputTokensPerSecond: Amount;
  estimatedUsd: Amount;
}

export function phaseOf(caller: string): string {
  return /^(verifier|merge verdict|merge|fixes|fit|recheck|follow.up|retry)\b/i.exec(caller)?.[1]?.toLowerCase() ?? "review";
}

export interface ReviewResult {
  succeeded: boolean;
  coverage: { completed: number; planned: number } | null;
  confirmedFindings: Amount;
}

/** A missing measurement makes that total unknown. Keep partial observations separately. */
function totals(rows: Attempt[]) {
  function sum(key: keyof Usage | "estimatedUsd", partial = false): Amount {
    let value: Amount = null;
    for (const row of rows) {
      if (row[key] !== null) value = (value ?? 0) + row[key];
      else if (!partial) return null;
    }
    return value;
  }
  const inputTokens = sum("inputTokens");
  const cachedTokens = sum("cachedTokens");
  const serviceMs = rows.reduce((sum, row) => sum + row.latencyMs - row.queueMs, 0);
  const outputTokens = sum("outputTokens");
  const observed = {
    inputTokens: sum("inputTokens", true), cachedTokens: sum("cachedTokens", true),
    uncachedTokens: sum("uncachedTokens", true), outputTokens: sum("outputTokens", true),
    cacheWriteTokens: sum("cacheWriteTokens", true), reasoningTokens: sum("reasoningTokens", true),
    actualUsd: sum("actualUsd", true), estimatedUsd: sum("estimatedUsd", true),
  };
  return {
    attempts: rows.length, retries: rows.filter((r) => r.attempt > 1).length,
    hedges: rows.filter((r) => r.hedged && r.attempt === 1).length,
    cancelled: rows.filter((r) => r.status === "cancelled").length,
    wasted: rows.filter((r) => r.status !== "success").length,
    inputTokens, cachedTokens, uncachedTokens: sum("uncachedTokens"), cacheWriteTokens: sum("cacheWriteTokens"),
    outputTokens, reasoningTokens: sum("reasoningTokens"),
    meanLatencyMs: rows.length ? rows.reduce((sum, row) => sum + row.latencyMs, 0) / rows.length : null,
    meanTtftMs: rows.length && rows.every((row) => row.ttftMs !== null)
      ? rows.reduce((sum, row) => sum + row.ttftMs!, 0) / rows.length : null,
    outputTokensPerSecond: serviceMs && outputTokens !== null ? outputTokens * 1000 / serviceMs : null,
    cacheHitRate: inputTokens && cachedTokens !== null ? cachedTokens / inputTokens : null,
    actualUsd: sum("actualUsd"), estimatedUsd: sum("estimatedUsd"), observed,
  };
}

function groups(rows: Attempt[], key: (row: Attempt) => string): Map<string, Attempt[]> {
  const result = new Map<string, Attempt[]>();
  for (const row of rows) {
    const name = key(row);
    const group = result.get(name);
    if (group) group.push(row);
    else result.set(name, [row]);
  }
  return result;
}

export class Inference {
  readonly attempts: Attempt[] = [];
  private readonly rates: Map<string, Price>;
  private readonly started = Date.now();
  private next = 0;

  constructor(pricing?: string) {
    this.rates = prices(pricing);
  }

  request(): number { return ++this.next; }

  private rateKey(row: Request): string {
    const specific = `${row.provider}/${row.model}`;
    return this.rates.has(specific) ? specific : row.model;
  }

  record(request: Request, result: {
    usage: Usage; status: Attempt["status"]; elapsedMs: number;
    httpStatus?: number; ttftMs?: Amount; estimatedUsd?: Amount; requestLatencyMs?: number;
  }): void {
    const { usage, elapsedMs } = result;
    const ttftMs = number(result.ttftMs);
    const seconds = elapsedMs / 1000;
    this.attempts.push({
      ...request, status: result.status, httpStatus: result.httpStatus ?? null,
      latencyMs: request.queueMs + elapsedMs, requestLatencyMs: result.requestLatencyMs ?? request.queueMs + elapsedMs, ttftMs,
      outputTokensPerSecond: seconds > 0 && usage.outputTokens !== null ? usage.outputTokens / seconds : null,
      ...usage, estimatedUsd: number(result.estimatedUsd) ?? estimate(this.rates.get(this.rateKey(request)), usage),
    });
  }

  report(result: ReviewResult) {
    const attempts = this.attempts;
    const grouped = (key: "caller" | "phase" | "model" | "provider") =>
      Object.fromEntries([...groups(attempts, (row) => row[key])].map(([name, rows]) => [name, totals(rows)]));
    const allowances = [];
    for (const [key, rows] of groups(attempts, (row) => this.rateKey(row))) {
      const allowance = this.rates.get(key)?.allowance;
      if (allowance === undefined) continue;
      const { inputTokens, outputTokens } = totals(rows);
      const used = inputTokens === null || outputTokens === null ? null : inputTokens + outputTokens;
      allowances.push({ key, allowance, used, remaining: used === null ? null : Math.max(0, allowance - used), overage: used === null ? null : Math.max(0, used - allowance) });
    }
    const all = totals(attempts);
    const cost = all.actualUsd ?? all.estimatedUsd;
    const summary = {
      ...result, ...all, latencyMs: Date.now() - this.started,
      costPerConfirmedFindingUsd: result.confirmedFindings && cost !== null ? cost / result.confirmedFindings : null,
    };
    return {
      version: 1, summary, attempts, allowances, fallback: totals(attempts.filter((r) => r.fallback)),
      byCaller: grouped("caller"), byPhase: grouped("phase"), byModel: grouped("model"), byProvider: grouped("provider"),
    };
  }

  async write(path: string, result: ReviewResult): Promise<string> {
    const report = this.report(result);
    const { summary: s } = report;
    const header: (keyof Attempt)[] = [
      "request", "attempt", "caller", "phase", "provider", "model", "hedged", "fallback", "status", "httpStatus",
      "latencyMs", "requestLatencyMs", "queueMs", "ttftMs", "outputTokensPerSecond", "inputTokens", "cachedTokens", "uncachedTokens",
      "cacheWriteTokens", "outputTokens", "reasoningTokens", "actualUsd", "estimatedUsd",
    ];
    const rows = report.attempts.map((row) => header.map((key) => cell(row[key])).join(","));
    await mkdir(dirname(path), { recursive: true });
    await save(path, `${JSON.stringify(report, null, 2)}\n`);
    await save(csvPath(path), [header.join(","), ...rows, ""].join("\r\n"));
    const usd = (cost: Amount) => cost === null ? "unknown" : `$${cost.toFixed(6)}`;
    const hit = s.cacheHitRate === null ? "unknown" : `${(s.cacheHitRate * 100).toFixed(1)}%`;
    return `inference: ${s.attempts} attempts (${s.retries} retries, ${s.hedges} hedges, ${s.cancelled} cancelled), ${s.inputTokens ?? "unknown"} input (${hit} cached), ${s.outputTokens ?? "unknown"} output, ${usd(s.actualUsd)} reported, ${usd(s.estimatedUsd)} estimated`;
  }
}

export function csvPath(path: string): string {
  const { dir, name } = parse(path);
  const sibling = join(dir, name + ".csv");
  return resolve(path) === resolve(sibling) ? path + ".csv" : sibling;
}

function cell(value: Attempt[keyof Attempt]): string {
  if (typeof value !== "string") return value === null ? "" : String(value);
  // Keep spreadsheet readers from interpreting a model or caller name as a formula.
  return '"' + value.replace(/^([\s]*[=+@-])/, "'$1").replaceAll('"', '""') + '"';
}

async function save(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
