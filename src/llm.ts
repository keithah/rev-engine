// A small client for any OpenAI-compatible chat completions API, or the OpenAI Responses API.
import { setTimeout as delay } from "node:timers/promises";
import { endpointOf, mergeBodies } from "./endpoint.ts";
import { normalizeUsage, phaseOf, reportedTtft, type Inference } from "./inference.ts";
import { ProviderCooling, schedule, SkippedAttempt } from "./scheduler.ts";
import type { ToolDefinition } from "./tools.ts";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /** Provider reasoning blocks, which some models need returned unchanged on the next turn. */
  reasoning_details?: unknown;
  /** Some chat providers require the reasoning text alongside the assistant's tool calls. */
  reasoning_content?: string;
  /** Response metadata only. A partial tool submission may still contain usable findings. */
  truncated?: boolean;
  /** Original Responses output, preserved in order for stateless replay and saved transcripts. */
  response_output?: Array<Record<string, unknown>>;
  /**
   * The upstream provider a routing endpoint reports it sent the call to. It is not enumerable,
   * so it is never sent back to the API with the conversation.
   */
  provider?: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  /** A tool name forces that tool; otherwise the model chooses. */
  forceTool?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  hedged?: boolean;
  /** A hash identifying calls with a shared prompt prefix. */
  cacheGroup?: string;
  /** Names who is asking, such as "s1" or "verifier", so usage can be totalled for each. */
  caller?: string;
  /** Limit for one network attempt, excluding the scheduler queue. */
  attemptTimeoutMs?: number;
  /** Reasoning effort for this call, in place of the client's. */
  effort?: string;
  /**
   * Fields merged into this call's request body, over the client's own extra fields, for what
   * the endpoint accepts beyond the standard API, such as routing or a reasoning budget.
   */
  extraBody?: Record<string, unknown>;
}

export type Chat = (request: ChatRequest) => Promise<ChatMessage>;

export interface Usage {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** Null when any call has no reported cost. */
  costUsd: number | null;
}

export function emptyUsage(): Usage {
  return { calls: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0 };
}

/** An unknown cost makes the total unknown, rather than silently undercounting it. */
export function addCosts(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

export function formatCost(cost: number | null, digits = 4): string {
  return cost === null ? "unknown" : `$${cost.toFixed(digits)}`;
}

export function roundedCost(cost: number | null): number | null {
  return cost === null ? null : Number(cost.toFixed(6));
}

export class ModelError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

const RETRY_DELAYS_MS = [1_000, 4_000, 10_000];
/** The longest one attempt may take. A call that stalls is cut off here and retried while the caller's time allows. */
const ATTEMPT_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_TOKENS = 16_000;

export function retryable(error: unknown): error is ModelError {
  return error instanceof ModelError && (error.status === 408 || error.status === 429 || (error.status >= 500 && error.status < 600));
}

export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value || value.startsWith("-")) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

interface Destination {
  baseUrl: string;
  apiKey: string;
}
interface Fallback extends Destination {
  model: string;
}

/** This variable holds secrets. Never include a parse error or any part of its value in diagnostics. */
export function apiFallbacks(raw: string | undefined): Fallback[] {
  if (!raw?.trim()) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list) || list.length > 3) throw new Error();
    return list.map((entry) => {
      if (typeof entry.model !== "string" || !entry.model.trim() || typeof entry.api_key !== "string" || typeof entry.base_url !== "string"
        || Object.keys(entry).some((key) => !["model", "base_url", "api_key"].includes(key))) throw new Error();
      const { baseUrl, apiKey } = endpointOf({ RB_MODEL_BASE_URL: entry.base_url, MODEL_API_KEY: entry.api_key }, "MODEL");
      if (/[^\x20-\x7e]/.test(apiKey)) throw new Error();
      return { baseUrl, apiKey, model: entry.model };
    });
  } catch {
    throw new Error("REV_ENGINE_API_FALLBACKS must be a JSON array of at most three valid chat endpoints with base_url, api_key and model");
  }
}

function aborted(signal?: AbortSignal): Error {
  return signal?.aborted ? new DOMException("model request cancelled", "AbortError") : new ModelError(408, "model request timed out");
}

// One breaker per origin in this review. A rate limit suppresses new calls immediately.
// Three consecutive transient failures also open the circuit until one probe can run.
class Circuits {
  private readonly state = new Map<string, { failures: number; until: number; probing: boolean }>();

  wait(provider: string): number {
    const state = this.state.get(provider);
    if (!state) return 0;
    return state.probing ? 250 : Math.max(0, state.until - Date.now());
  }

  // A scheduler cooldown may come from another process, or from a failure
  // already counted by finish. Observing it is not another failed probe.
  cool(provider: string, ms: number): void {
    const state = this.state.get(provider) ?? { failures: 0, until: 0, probing: false };
    state.until = Math.max(state.until, Date.now() + ms);
    this.state.set(provider, state);
  }

  admit(provider: string): "request" | "probe" {
    const state = this.state.get(provider);
    if (this.wait(provider)) throw new SkippedAttempt();
    if (!state?.until) return "request";
    state.probing = true;
    return "probe";
  }

  finish(provider: string, failure: unknown, probe: boolean): void {
    const state = this.state.get(provider) ?? { failures: 0, until: 0, probing: false };
    if (probe) state.probing = false;
    if (retryable(failure)) {
      state.failures++;
      const cooldown = state.failures >= 3 ? 15_000 : failure.status === 429 ? 1_000 : 0;
      const ms = Math.max(cooldown, failure.retryAfterMs ?? 0);
      if (ms) state.until = Math.max(state.until, Date.now() + ms);
      this.state.set(provider, state);
    } else if (!failure && (!state.until || (probe && state.until <= Date.now()))) {
      // An older in-flight request cannot establish recovery for a new circuit.
      this.state.delete(provider);
    }
  }
}

export interface ClientOptions {
  apiKey: string;
  baseUrl: string;
  /** "responses" calls the OpenAI Responses API; otherwise chat completions. */
  api?: "chat" | "responses";
  /** Fields merged into every request body, such as an endpoint's usage options. */
  extraBody?: Record<string, unknown>;
  /** Fields merged into the request body of each model whose name starts with the key, such as a caching option. */
  extraBodyByModel?: Record<string, Record<string, unknown>>;
  effort: string | null;
  usage: Usage;
  /** Filled with the usage of each caller that names itself in its requests. */
  usageByCaller?: Map<string, Usage>;
  fetchImpl?: typeof fetch;
  inference?: Inference;
  /** Only explicitly authorized same-model chat endpoints are eligible. */
  fallbacks?: Fallback[];
  /** This client is itself a fallback for Claude Code. */
  fallback?: boolean;
  optimized?: boolean;
}

export function createChat(options: ClientOptions): Chat {
  const fetchImpl = options.fetchImpl ?? fetch;
  // The Responses API lets encrypted reasoning be replayed without storing the conversation with the provider.
  const responses = options.api === "responses";
  const fallbacks = responses ? [] : options.fallbacks ?? [];
  const optimized = options.optimized || fallbacks.length > 0;
  const circuits = optimized ? new Circuits() : undefined;
  if (/[^\x20-\x7e]/.test(options.apiKey)) throw new Error("invalid model API credential");

  /**
   * The request body: the extra fields for every model, then those for this model, then the call's
   * own, and last the standard fields the client sets, which always win.
   */
  function bodyOf(request: ChatRequest, standard: Record<string, unknown>): Record<string, unknown> {
    const forModel = Object.entries(options.extraBodyByModel ?? {})
      .filter(([prefix]) => request.model.startsWith(prefix))
      .sort(([a], [b]) => a.length - b.length)
      .map(([, fields]) => fields);
    return { ...mergeBodies(options.extraBody, ...forModel, request.extraBody), ...standard };
  }

  function recordUsage(request: ChatRequest, spent: Omit<Usage, "calls">): void {
    const totals = [options.usage];
    if (request.caller && options.usageByCaller) {
      if (!options.usageByCaller.has(request.caller)) options.usageByCaller.set(request.caller, emptyUsage());
      totals.push(options.usageByCaller.get(request.caller)!);
    }
    for (const usage of totals) {
      usage.calls += 1;
      usage.promptTokens += spent.promptTokens;
      usage.completionTokens += spent.completionTokens;
      usage.cachedTokens += spent.cachedTokens;
      usage.costUsd = addCosts(usage.costUsd, spent.costUsd);
    }
  }

  function responsesBody(request: ChatRequest): Record<string, unknown> {
    const effort = request.effort ?? options.effort;
    const input: unknown[] = [];
    for (const message of request.messages) {
      if (message.role === "tool") {
        input.push({ type: "function_call_output", call_id: message.tool_call_id, output: message.content ?? "" });
        continue;
      }
      if (message.role === "assistant") {
        if (message.response_output) {
          input.push(...message.response_output);
          continue;
        }
        // Older transcripts may have only normalized fields. Do not replay lone reasoning.
        if ((message.content || message.tool_calls?.length) && Array.isArray(message.reasoning_details)) input.push(...message.reasoning_details);
        if (message.content) input.push({ role: "assistant", content: message.content });
        for (const call of message.tool_calls ?? []) {
          input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments });
        }
        continue;
      }
      input.push({ role: message.role, content: message.content ?? "" });
    }
    const body = bodyOf(request, {
      model: request.model,
      tools: request.tools.map((tool) => ({ type: "function", name: tool.function.name, description: tool.function.description, parameters: tool.function.parameters, strict: false })),
      input,
      // Require a tool on this endpoint so a plain-text answer cannot bypass the
      // submission/second-look protocol. Chat-completions providers retain their existing policy.
      tool_choice: request.forceTool ? { type: "function", name: request.forceTool } : (request.tools.length ? "required" : "auto"),
      max_output_tokens: MAX_OUTPUT_TOKENS,
      store: false,
      include: ["reasoning.encrypted_content"],
    });
    if (effort && body.reasoning === undefined) body.reasoning = { effort };
    return body;
  }

  function responsesReply(payload: any): ChatMessage {
    if (!Array.isArray(payload?.output)) throw new ModelError(502, "model API returned no message");
    if (payload.status && payload.status !== "completed" && payload.status !== "incomplete") {
      throw new ModelError(502, "model API returned an unsuccessful response");
    }

    const texts: string[] = [];
    const calls: ToolCall[] = [];
    const reasoning: unknown[] = [];
    for (const item of payload.output) {
      if (!item || typeof item !== "object") throw new ModelError(502, "model API returned an invalid output item");
      if (item.type === "reasoning") reasoning.push(item);
      else if (item.type === "function_call") calls.push({ id: String(item.call_id), type: "function", function: { name: String(item.name ?? ""), arguments: String(item.arguments ?? "") } });
      else if (item.type === "message") {
        for (const part of item.content ?? []) if (part.type === "output_text") texts.push(String(part.text ?? ""));
      }
    }
    const result: ChatMessage = { role: "assistant", content: texts.length ? texts.join("\n") : null };
    if (calls.length) result.tool_calls = calls;
    if (payload.status === "incomplete") Object.defineProperty(result, "truncated", { value: true });
    // Token exhaustion can leave only unfinished reasoning. Let the agent ask again
    // without placing that unusable turn into the next request. Keep partial calls so
    // the agent can recover complete findings from a truncated submission.
    if (texts.length || calls.length) {
      result.response_output = payload.output;
      if (reasoning.length) result.reasoning_details = reasoning;
    }
    return result;
  }

  function chatBody(request: ChatRequest, alternate: boolean): Record<string, unknown> {
    const standard = {
      model: request.model,
      tools: request.tools,
      messages: request.messages.map(({ response_output, provider, truncated, ...message }) => message),
      tool_choice: request.forceTool ? { type: "function", function: { name: request.forceTool } } : "auto",
      max_tokens: MAX_OUTPUT_TOKENS,
    };
    // An alternate gets the conversation and standard fields, never another endpoint's extras.
    const body: Record<string, unknown> = alternate ? standard : bodyOf(request, standard);
    // The standard effort field, unless the extra fields already say how the model should reason.
    const effort = request.effort ?? options.effort;
    if (effort && body.reasoning === undefined && body.reasoning_effort === undefined) body.reasoning_effort = effort;
    return body;
  }

  function chatReply(payload: any): ChatMessage {
    const message = payload?.choices?.[0]?.message;
    if (!message || typeof message !== "object") throw new ModelError(502, "model API returned no message");
    const result: ChatMessage = { role: "assistant", content: typeof message.content === "string" ? message.content : null };
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
      result.tool_calls = message.tool_calls.map((call: any, index: number): ToolCall => ({
        id: String(call.id ?? `call_${index}`),
        type: "function",
        function: { name: String(call.function?.name ?? ""), arguments: String(call.function?.arguments ?? "") },
      }));
    }
    if (message.reasoning_details) result.reasoning_details = message.reasoning_details;
    if (typeof message.reasoning_content === "string") result.reasoning_content = message.reasoning_content;
    // An error or content filter can still return valid-looking arguments.
    // Keep partial proposals for correction but never certify checked coverage.
    const finish = payload.choices[0].finish_reason;
    if (finish !== undefined && !["stop", "tool_calls", "function_call"].includes(finish)) {
      Object.defineProperty(result, "truncated", { value: true });
    }
    if (typeof payload.provider === "string" && /^[\w .()-]{1,80}$/.test(payload.provider)) Object.defineProperty(result, "provider", { value: payload.provider, enumerable: false });
    return result;
  }

  async function send(target: Destination, body: string, signal: AbortSignal): Promise<{ response: Response; payload: any }> {
    let response: Response;
    let text: string;
    try {
      response = await fetchImpl(`${target.baseUrl.replace(/\/$/, "")}/${responses ? "responses" : "chat/completions"}`, {
        method: "POST",
        // A redirect must never forward reviewed code to a destination the operator did not choose.
        redirect: "error",
        headers: { authorization: `Bearer ${target.apiKey}`, "content-type": "application/json", "x-title": "rev-engine" },
        body, signal,
      });
      text = await response.text();
    } catch (error) {
      // Neither a network exception nor an error body is safe to log. Treat local errors
      // (including disallowed redirects) separately so they never trigger failover.
      if (signal.aborted) throw error;
      if (error instanceof Error && !/redirect/i.test(String(error.cause)) &&
          /fetch failed|network|socket|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|terminated|timeout/i.test(error.message)) {
        throw new ModelError(502, "model API network failure");
      }
      throw new Error("could not send model request");
    }
    let payload: any;
    try { payload = JSON.parse(text); } catch { /* non-JSON error pages still carry a useful HTTP status */ }
    return { response, payload };
  }

  async function dispatch(
    request: ChatRequest, id: number, attempt: number, target: Destination, body: string, signal: AbortSignal, requestStarted: number,
    queued: number, canFailover: boolean,
  ): Promise<ChatMessage> {
    const provider = new URL(target.baseUrl).origin;
    const caller = request.caller ?? "anonymous";
    const secondLook = request.messages.some((message) => message.tool_calls?.some((call) => call.function.name === "submit_review"));
    const tokens = Math.ceil(Buffer.byteLength(body) / 3) + MAX_OUTPUT_TOKENS;
    // Even a single origin can be unavailable past the deadline. Only clients with
    // a circuit can wait outside the scheduler without immediately requeueing.
    const reroute = Boolean(circuits);
    return schedule({ provider, model: request.model, caller, tokens, signal, reroute, ...(request.cacheGroup ? { cacheGroup: request.cacheGroup } : {}) }, async () => {
      const started = Date.now();
      if (signal.aborted || started >= requestStarted + request.timeoutMs) throw new SkippedAttempt();
      // The circuit may have opened while this attempt waited in the scheduler.
      const probe = circuits?.admit(provider) === "probe";
      const limit = request.attemptTimeoutMs ?? (optimized ? request.timeoutMs : ATTEMPT_TIMEOUT_MS);
      // Budget after admission. A stall should leave a quarter of the remaining
      // call (at most a minute) for an untried, available same-model endpoint.
      const remaining = requestStarted + request.timeoutMs - started;
      const reserve = canFailover ? Math.min(60_000, remaining / 4) : 0;
      const timeout = optimized ? Math.min(limit, remaining - reserve) : Math.min(limit, ATTEMPT_TIMEOUT_MS);
      const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.ceil(timeout)))]);
      let usage = normalizeUsage(null);
      let httpStatus: number | undefined;
      let ttftMs: number | null = null;
      let failure: unknown;
      try {
        const { response, payload } = await send(target, body, attemptSignal);
        httpStatus = response.status;
        usage = normalizeUsage(payload?.usage);
        ttftMs = reportedTtft(payload);
        if (attemptSignal.aborted) throw aborted(request.signal);
        const retry = retryAfterMs(response.headers.get("retry-after"));
        if (!response.ok) throw new ModelError(response.status, `model API returned ${response.status}`, retry);
        if (!payload) throw new ModelError(502, "model API returned no JSON response");
        if (payload.error) {
          const code = Number(payload.error.code ?? payload.error.status);
          const kind = String(payload.error.code ?? payload.error.type ?? "");
          const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code
            : /rate.?limit/i.test(kind) ? 429 : /server|overload|unavailable|timeout/i.test(kind) ? 503
            : kind ? 400 : 502;
          throw new ModelError(status, `model API error ${status}`, retry);
        }
        const reply = responses ? responsesReply(payload) : chatReply(payload);
        // Preserve the original, successful-call counters in the benchmark findings file.
        recordUsage(request, {
          promptTokens: usage.inputTokens ?? 0, completionTokens: usage.outputTokens ?? 0,
          cachedTokens: usage.cachedTokens ?? 0, costUsd: usage.actualUsd,
        });
        return reply;
      } catch (error) {
        failure = attemptSignal.aborted ? aborted(request.signal) : error;
        throw failure;
      } finally {
        circuits?.finish(provider, failure, probe);
        options.inference?.record({
          request: id, attempt, caller, phase: secondLook ? "second look" : phaseOf(caller), provider, model: request.model,
          hedged: Boolean(request.hedged), fallback: Boolean(options.fallback || target !== options), queueMs: started - queued,
        }, {
          usage, elapsedMs: Date.now() - started, requestLatencyMs: Date.now() - requestStarted, ttftMs, ...(httpStatus !== undefined ? { httpStatus } : {}),
          status: !failure ? "success" : request.signal?.aborted ? "cancelled" : attemptSignal.aborted ? "timeout" : "failed",
        });
      }
    });
  }

  return async function chat(request: ChatRequest): Promise<ChatMessage> {
    const requestStarted = Date.now();
    const deadline = requestStarted + request.timeoutMs;
    if (request.signal?.aborted || request.timeoutMs <= 0) throw aborted(request.signal);
    const timeout = AbortSignal.timeout(Math.ceil(request.timeoutMs));
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    const targets: Destination[] = [options, ...fallbacks.filter((entry) => entry.model === request.model && entry.baseUrl !== options.baseUrl)];
    const providers = targets.map((target) => new URL(target.baseUrl).origin);
    const id = options.inference?.request() ?? 0;
    // Reuse serialization across retries. Keep a separate standard-only body for alternates.
    const primary = JSON.stringify(responses ? responsesBody(request) : chatBody(request, false));
    let alternate: string | undefined;
    let last: ModelError | undefined;
    let attempt = 0;
    let next = 0;
    let queued = Date.now();
    // Local cooldown and backoff count toward the request deadline. Preserve
    // any time already spent in the scheduler before a provider was skipped.
    const wait = async (ms: number): Promise<void> => {
      const start = Date.now();
      try { await delay(ms, undefined, { signal }); } catch { throw aborted(request.signal); }
      queued += Date.now() - start;
    };
    const tried = new Set<number>();
    let retryAt = 0;
    for (;;) {
      if (signal.aborted || Date.now() >= deadline) throw aborted(request.signal);
      const waits = providers.map((provider) => circuits?.wait(provider) ?? 0);
      const ready = targets.map((_, i) => (next + i) % targets.length).filter((i) => !waits[i]);
      const index = ready.find((i) => !tried.has(i)) ?? ready[0];
      if (index === undefined) {
        const cooldown = Math.min(...waits);
        if (Date.now() + cooldown >= deadline) throw last ?? new ModelError(503, "model providers cooling down", cooldown);
        await wait(cooldown);
        continue;
      }
      // An untried endpoint may run immediately. If the scheduler turns it
      // away too, retain the original backoff for endpoints we already tried.
      const now = Date.now();
      if (last && tried.has(index) && retryAt > now) {
        if (retryAt >= deadline) throw last;
        await wait(retryAt - now);
        retryAt = 0;
        continue;
      }
      const target = targets[index]!;
      const body = target === options ? primary : (alternate ??= JSON.stringify(chatBody(request, true)));
      try {
        const canFailover = attempt < RETRY_DELAYS_MS.length && ready.some((i) => i !== index && !tried.has(i));
        return await dispatch(request, id, attempt + 1, target, body, signal, requestStarted, queued, canFailover);
      } catch (error) {
        if (signal.aborted) throw aborted(request.signal);
        if (error instanceof ProviderCooling) circuits?.cool(providers[index]!, error.retryAfterMs);
        if (error instanceof SkippedAttempt) continue;
        if (!retryable(error) || attempt >= RETRY_DELAYS_MS.length) throw error;
        last = error;
        tried.add(index);
        next = (index + 1) % targets.length;
        const backoff = optimized ? Math.ceil(1000 * 2 ** attempt * (1 + Math.random() / 2)) : RETRY_DELAYS_MS[attempt]!;
        attempt++;
        queued = Date.now();
        retryAt = queued + Math.max(backoff, targets.length === 1 ? error.retryAfterMs ?? 0 : 0);
      }
    }
  };
}
