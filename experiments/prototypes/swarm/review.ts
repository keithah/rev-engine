// A prototype review by a swarm of cheap agents. The diff is cut into chunks, and each
// chunk gets one agent per chunk task; a few global passes cover the whole change.
// Their findings are merged, checked by several verifiers that vote, and ranked.
//
// Turned on with RB_CONFIG_SWARM=on. The swarm's own settings:
//   RB_CONFIG_SWARM_SPLIT  task (one agent per chunk and task, the default) or chunk (one agent per chunk with every chunk task)
//   RB_CONFIG_SWARM_CHUNKS the most chunks to cut the diff into, 1 to 40, default 10
//   RB_CONFIG_SWARM_VOTES  verifiers per batch of findings, 0 to 5, default 3; 0 skips verification
//   RB_CONFIG_SWARM_TASKS  a comma-separated subset of the task names, default all
//   RB_CONFIG_SWARM_MERGE  on (a model groups repeats before verification, the default) or off (the word-based merge only)
//   RB_CONFIG_SWARM_TARGET seconds the whole review should take, 30 to 780, default 60, or 0 to use the benchmark's budget.
//                          A target turns on the fast pace: short agents, slow calls duplicated, one-turn verifiers.
//   RB_CONFIG_SWARM_LIMIT  seconds after which a fast review is cut off, default 90 with the default target, else the target
//   RB_CONFIG_PROFILE      balanced, maximum-quality or economy enable checked coverage and queue-aware deadlines
//   RB_CONFIG_SWARM_HEDGE  on or off, default off for economy and on for other fast reviews
//   RB_CONFIG_SWARM_CONCURRENCY upper bound on active jobs as well as concurrent model requests
//   RB_CONFIG_SWARM_PROVIDERS and RB_CONFIG_SWARM_EFFORT default to MODEL_DEFAULTS for the model, if it is listed there
//   RB_CONFIG_SWARM_SORT   latency or throughput asks OpenRouter to route every call by it; unset leaves routing alone
//   RB_CONFIG_SWARM_EFFORT reasoning effort for the swarm's calls, such as low; unset uses RB_CONFIG_EFFORT
//   RB_CONFIG_SWARM_REASONING_TOKENS the most tokens a swarm call may reason for, 100 to 32000; replaces the effort
//   RB_CONFIG_SWARM_CONTEXT rich (the default) or basic: rich chunk agents also get the code around each use of a changed
//                          name, the definitions of what the chunk calls, matching tests, and the code before the change
//
// Every run writes swarm.json beside the findings file: the chunks, each agent's
// findings and checklist, what the merge folded together, each verifier's vote and
// reason, and what the cap cut. With the transcripts and context.json, a missed
// finding can be traced to the step that lost it.
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runAgent, SubmissionProblem, WRAP_UP_MS, type SecondLook } from "../../../src/agent.ts";
import { EvidenceIndex, evidenceEnabled } from "../../../src/evidence.ts";
import type { Config } from "../../../src/config.ts";
import { applyVerdicts, dedupe, normalizeCandidates, parseDiff, parseVerdicts, repeatsDecided, toOutput, type Candidate, type Verdict } from "../../../src/findings.ts";
import { openIncremental } from "../../../src/incremental.ts";
import { ModelError, type Chat } from "../../../src/llm.ts";
import { loadPrior } from "../../../src/prior.ts";
import { diffInPrompt, submitVerdicts, submitVerdictsWithPrior, verifierPrompt } from "../../../src/prompts.ts";
import { loadPullRequest, loadRules, type DecidedRepeat, type ReviewContext, type ReviewOutcome } from "../../../src/review.ts";
import { Workspace, readTools } from "../../../src/tools.ts";
import { mergeRepeats, type MergeResult } from "./merge.ts";
import { chunk, chunkContext, chunkSymbols, describeChunk, findMentions, numbered, splitDiff, units, type Chunk, type HunkPositions } from "./chunks.ts";
import { chunkPrompt, coverageInstructions, globalPrompt, reviewerPrefix, sharedSection, snippetsSection, submitCheckedReview, submitFastReview, submitSwarmReview, SWARM_SYSTEM, SWARM_VERIFIER_SYSTEM } from "./prompts.ts";
import { checkBallot, evidenceLines, recoverable, reviewProgress, type Completion } from "./completion.ts";
import { calledNames, findDefinitions, findingEvidence, namesInFinding, richContext } from "./context.ts";
import { CHUNK_TASKS, DEFAULT_TASK_NAMES, GLOBAL_TASKS, TASK_NAMES, type SwarmTask } from "./tasks.ts";

const VERIFY_BATCH = 12;
/**
 * Swarm settings that scored best with a given model. They are defaults rather than labels because
 * ReviewBench builds a configuration's row id from its label values and allows at most 64 characters.
 */
const MODEL_DEFAULTS: Record<string, { providers: string[]; effort: string }> = {
  // Together served it fastest and lost the fewest agents. Reasoning off kept calls to a few seconds.
  "deepseek/deepseek-v4.1-flash-1017": { providers: ["together"], effort: "none" },
};
/** The most checkout files listed when looking for tests that match the changed files. */
const MAX_INDEXED_FILES = 20_000;
/** Lines of code shown above and below a finding to a verifier that has no time to read files. */
const SNIPPET_LINES = 15;

/** How the swarm spends its time. The normal pace fills the benchmark's budget; the fast pace aims at a target. */
export interface Pace {
  /** Shares of the time available by which the review agents and the whole swarm must be done. */
  reviewShare: number;
  finishShare: number;
  chunkTurns: number;
  globalTurns: number;
  verifyTurns: number;
  /** Model calls in flight at once, across the whole swarm. */
  concurrency: number;
  /** A cheap model answers one turn in seconds, so a call this slow has stalled and is cut off and retried. */
  callTimeoutMs: number;
  /** A call still running after this long is sent again, and the first answer wins; 0 never sends it again. */
  hedgeMs: number;
  /** An agent that would start with less review time than this left is skipped; it could only skim. */
  minStartMs: number;
  /** A failed agent is run again in a new conversation when this much review time is left. */
  minRetryMs: number;
  /** The longest the model merge may take, so verification keeps its time. */
  mergeMs: number;
  minVerifyMs: number;
  /** Time each agent keeps back for its submission; null keeps the tool loop's default. */
  wrapUpMs: number | null;
}

export const NORMAL_PACE: Pace = {
  reviewShare: 0.6, finishShare: 0.92, chunkTurns: 10, globalTurns: 16, verifyTurns: 12, concurrency: 16,
  callTimeoutMs: 90_000, hedgeMs: 0, minStartMs: 120_000, minRetryMs: 180_000, mergeMs: 120_000, minVerifyMs: 60_000, wrapUpMs: null,
};

/**
 * The pace for a review that must end within `seconds`. Every agent starts at once and may
 * spend nearly the whole review window on its first answer, because answering from the
 * context takes one long call. A call that reasons is sent again only when it runs past
 * 40% of the target, which a healthy answer rarely does. Without reasoning a call answers
 * in seconds, so one still running after a sixth of the target has stalled and is sent
 * again then. Verifiers decide in one turn from the code shown.
 */
export function fastPace(seconds: number, reasoning = true): Pace {
  const ms = seconds * 1000;
  const reviewShare = 0.65;
  return {
    reviewShare, finishShare: 0.92, chunkTurns: 6, globalTurns: 6, verifyTurns: 1, concurrency: 64,
    callTimeoutMs: Math.round(ms * reviewShare), hedgeMs: Math.round(reasoning ? ms * 0.4 : ms / 6), minStartMs: Math.round(ms * 0.3), minRetryMs: Infinity,
    mergeMs: Math.round(ms * 0.15), minVerifyMs: Math.round(ms * 0.12), wrapUpMs: Math.round(ms * 0.1),
  };
}

/**
 * The second look of a fast agent. Its first findings are already in, so it reads only to
 * settle what the context left open, and every round's findings are kept.
 */
export const FAST_SECOND_LOOK: SecondLook = {
  message: (round) => round > 3 ? null
    : "Your findings so far are saved. If a step of your task needs code you have not seen, such as a caller, a definition or a test, read it now with several reads in one turn. Then call submit_review again with only new findings, or with an empty list. You may be stopped at any time, so do not repeat findings you already submitted.",
  combine: (submissions) => ({
    findings: submissions.flatMap((submission) => Array.isArray(submission.findings) ? submission.findings : []),
    checked: submissions.flatMap((submission) => Array.isArray(submission.checked) ? submission.checked : []),
  }),
};

const CHECKED_SECOND_LOOK: SecondLook = {
  ...FAST_SECOND_LOOK,
  message: (round) => round > 3 ? null
    : "Recheck your conclusions for missed problems. Batch any needed reads now. Submit only new findings (or findings: []) with the full checked list in order. Return unresolved: [] if all steps are complete.",
};

export interface SwarmSettings {
  profile: "balanced" | "economy" | "maximum-quality" | null;
  hedge: boolean;
  concurrency: number;
  split: "task" | "chunk";
  chunks: number;
  votes: number;
  tasks: string[];
  merge: boolean;
  /** Seconds the review should take; 0 uses the benchmark's budget. */
  target: number;
  /** Seconds before cutoff. Zero uses the run budget in profiles and the target in legacy fast runs. */
  limit: number;
  /** OpenRouter providers allowed to serve the swarm's calls; all when empty. */
  providers: string[];
  /** How many independent agents run each job. Two runs find different problems, so copies raise recall. */
  copies: number;
  sort: "latency" | "throughput" | null;
  effort: string | null;
  reasoningTokens: number | null;
  context: "basic" | "rich";
  /** With rich context, also shows a one-turn verifier where the names in each finding are used. */
  evidence: boolean;
}

type Env = Record<string, string | undefined>;

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

/**
 * The OpenRouter request fields for the swarm's routing and reasoning settings: a provider
 * sort or allow-list, and a reasoning token budget in place of the effort. The swarm is tuned
 * on OpenRouter, so these fields are its own; the chat client sends them as given.
 */
export function routingBody(settings: Pick<SwarmSettings, "sort" | "providers" | "reasoningTokens">): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (settings.sort || settings.providers.length) {
    body.provider = {
      ...(settings.sort ? { sort: settings.sort } : {}),
      ...(settings.providers.length ? { only: settings.providers, allow_fallbacks: false } : {}),
    };
  }
  if (settings.reasoningTokens) body.reasoning = { max_tokens: settings.reasoningTokens };
  return body;
}

export function swarmSettings(env: Env): SwarmSettings {
  const profile = env.RB_CONFIG_PROFILE?.trim() || null;
  if (profile !== null && profile !== "balanced" && profile !== "economy" && profile !== "maximum-quality") {
    throw new Error("RB_CONFIG_PROFILE must be balanced, economy or maximum-quality");
  }
  const split = env.RB_CONFIG_SWARM_SPLIT?.trim() || "task";
  if (split !== "task" && split !== "chunk") throw new Error("RB_CONFIG_SWARM_SPLIT must be task or chunk");
  const tasks = env.RB_CONFIG_SWARM_TASKS?.trim() ? env.RB_CONFIG_SWARM_TASKS.split(",").map((name) => name.trim()).filter(Boolean) : DEFAULT_TASK_NAMES;
  for (const name of tasks) {
    if (!TASK_NAMES.includes(name)) throw new Error(`RB_CONFIG_SWARM_TASKS names an unknown task "${name}"; the choices are ${TASK_NAMES.join(", ")}`);
  }
  const merge = env.RB_CONFIG_SWARM_MERGE?.trim() || "on";
  if (merge !== "on" && merge !== "off") throw new Error("RB_CONFIG_SWARM_MERGE must be on or off");
  // The defaults are the settings that scored best, so a benchmark configuration needs few labels.
  const target = integer(env, "RB_CONFIG_SWARM_TARGET", 60, 0, 780);
  if (target && target < 30) throw new Error("RB_CONFIG_SWARM_TARGET must be 0 or from 30 to 780");
  const hedge = env.RB_CONFIG_SWARM_HEDGE?.trim() || (profile === "economy" || !target ? "off" : "on");
  if (hedge !== "on" && hedge !== "off") throw new Error("RB_CONFIG_SWARM_HEDGE must be on or off");
  const limit = integer(env, "RB_CONFIG_SWARM_LIMIT", profile || env.RB_CONFIG_SWARM_TARGET?.trim() ? 0 : 90, 0, 780);
  if (limit && (!target || limit < target)) throw new Error("RB_CONFIG_SWARM_LIMIT needs RB_CONFIG_SWARM_TARGET and must not be below it");
  const known = MODEL_DEFAULTS[env.RB_CONFIG_MODEL?.trim() ?? ""];
  const providers = (env.RB_CONFIG_SWARM_PROVIDERS ?? known?.providers.join(",") ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  const sort = env.RB_CONFIG_SWARM_SORT?.trim() || null;
  if (sort !== null && sort !== "latency" && sort !== "throughput") throw new Error("RB_CONFIG_SWARM_SORT must be latency or throughput");
  const effort = env.RB_CONFIG_SWARM_EFFORT?.trim() || known?.effort || null;
  if (effort !== null && !["none", "minimal", "low", "medium", "high"].includes(effort)) throw new Error("RB_CONFIG_SWARM_EFFORT must be none, minimal, low, medium or high");
  const reasoningTokens = integer(env, "RB_CONFIG_SWARM_REASONING_TOKENS", 0, 0, 32_000) || null;
  if (reasoningTokens !== null && reasoningTokens < 100) throw new Error("RB_CONFIG_SWARM_REASONING_TOKENS must be from 100 to 32000");
  const context = env.RB_CONFIG_SWARM_CONTEXT?.trim() || "rich";
  if (context !== "basic" && context !== "rich") throw new Error("RB_CONFIG_SWARM_CONTEXT must be basic or rich");
  const evidence = env.RB_CONFIG_SWARM_EVIDENCE?.trim() || "off";
  if (evidence !== "on" && evidence !== "off") throw new Error("RB_CONFIG_SWARM_EVIDENCE must be on or off");
  return {
    profile, hedge: hedge === "on",
    concurrency: integer(env, "RB_CONFIG_SWARM_CONCURRENCY", target ? fastPace(target).concurrency : NORMAL_PACE.concurrency, 1, Number.MAX_SAFE_INTEGER),
    // Agent mode values recall, and a second copy of every agent raised it without costing precision.
    copies: integer(env, "RB_CONFIG_SWARM_COPIES", env.RB_CONFIG_MODE?.trim() === "agent" ? 2 : 1, 1, 4),
    evidence: evidence === "on",
    limit,
    providers,
    target,
    sort,
    effort,
    reasoningTokens,
    context,
    merge: merge === "on",
    split,
    chunks: integer(env, "RB_CONFIG_SWARM_CHUNKS", 10, 1, 40),
    votes: integer(env, "RB_CONFIG_SWARM_VOTES", 3, 0, 5),
    tasks,
  };
}

export function describeSwarm(settings: SwarmSettings): string {
  const limit = settings.limit || (settings.profile ? "budget" : "target");
  return `swarm_split=${settings.split} swarm_chunks=${settings.chunks} swarm_votes=${settings.votes} swarm_tasks=${settings.tasks.join(",")} swarm_merge=${settings.merge ? "on" : "off"} swarm_target=${settings.target || "budget"} swarm_limit=${limit} swarm_providers=${settings.providers.join(",") || "any"} swarm_sort=${settings.sort ?? "default"} swarm_effort=${settings.effort ?? "default"} swarm_reasoning_tokens=${settings.reasoningTokens ?? "default"} swarm_context=${settings.context} swarm_evidence=${settings.evidence ? "on" : "off"} swarm_copies=${settings.copies} profile=${settings.profile ?? "legacy"} swarm_hedge=${settings.hedge ? "on" : "off"} swarm_concurrency=${settings.concurrency}`;
}

/** Runs at most `size` of the given jobs at a time. */
function pool(size: number): <T>(job: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (job) => {
    if (running >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    running += 1;
    try {
      return await job();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}

/**
 * Sends a call again when it has run for `afterMs`, and returns whichever answer comes
 * first. Cancel the loser, including any queued attempts or backoff. Providers may
 * still bill both calls. `sent` counts the calls sent again.
 */
export function hedge(chat: Chat, afterMs: number, sent: { count: number }): Chat {
  return async (request) => {
    if (afterMs <= 0 || request.timeoutMs <= afterMs || request.signal?.aborted) return chat(request);
    const deadline = Date.now() + request.timeoutMs;
    const primary = new AbortController();
    const backup = new AbortController();
    const signal = (source: AbortController) => request.signal ? AbortSignal.any([request.signal, source.signal]) : source.signal;
    const first = chat({ ...request, signal: signal(primary) });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<"slow">((resolve) => { timer = setTimeout(resolve, afterMs, "slow"); });
    const settled = await Promise.race([first.then((message) => ({ message }), (error: unknown) => ({ error })), slow]);
    clearTimeout(timer);
    if (settled !== "slow") {
      if ("error" in settled) throw settled.error;
      return settled.message;
    }
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0 || request.signal?.aborted) return first;
    sent.count += 1;
    const second = chat({ ...request, timeoutMs, signal: signal(backup), hedged: true });
    try {
      const winner = await Promise.any([
        first.then((message) => ({ message, loser: backup, pending: second })),
        second.then((message) => ({ message, loser: primary, pending: first })),
      ]);
      winner.loser.abort();
      // Let the transport record the cancellation before the final report. An
      // adapter ignoring cancellation should never hold up the winning answer.
      const grace = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.min(100, deadline - Date.now())); });
      await Promise.race([winner.pending.catch(() => {}), grace]);
      clearTimeout(timer);
      return winner.message;
    } catch (error) {
      throw error instanceof AggregateError ? error.errors[0] : error;
    }
  };
}

/**
 * Combines several verifiers' verdicts into one per finding. A finding is rejected when
 * most of the verifiers that answered rejected it, and is a duplicate when most named
 * the same finding it repeats. A finding no verifier answered for counts as uncertain.
 */
export function tally(ids: string[], ballots: Verdict[][]): Verdict[] {
  return ids.map((id) => {
    const votes = ballots.map((ballot) => ballot.find((verdict) => verdict.id === id)).filter((verdict) => verdict !== undefined);
    if (!votes.length) return { id, verdict: "uncertain", duplicateOf: null };
    const rejected = votes.filter((vote) => vote.verdict === "rejected").length * 2 > votes.length;
    const targets = new Map<string, number>();
    for (const vote of votes) if (vote.duplicateOf) targets.set(vote.duplicateOf, (targets.get(vote.duplicateOf) ?? 0) + 1);
    const duplicateOf = [...targets].find(([, count]) => count * 2 > votes.length)?.[0] ?? null;
    // A finding repeats an earlier decided one when most votes name the same one with no reason to raise it again.
    const earlier = new Map<string, number>();
    for (const vote of votes) if (vote.repeatOf && vote.exceptionHolds !== true) earlier.set(vote.repeatOf, (earlier.get(vote.repeatOf) ?? 0) + 1);
    const repeatOf = [...earlier].find(([, count]) => count * 2 > votes.length)?.[0] ?? null;
    return { id, verdict: rejected ? "rejected" : "confirmed", duplicateOf, ...(repeatOf ? { repeatOf, exceptionHolds: false } : {}) };
  });
}

/**
 * Most severe first; within a severity, the findings more agents reported first, then
 * the most confident. Agreement between independent agents is the swarm's best evidence.
 */
export function rankBySupport(candidates: Candidate[], support: Map<string, number>, max: number): Candidate[] {
  const severity = { high: 0, medium: 1, low: 2 } as const;
  return candidates
    .map((candidate, position) => ({ candidate, position }))
    .sort((a, b) =>
      severity[a.candidate.severity] - severity[b.candidate.severity]
      || (support.get(b.candidate.id) ?? 1) - (support.get(a.candidate.id) ?? 1)
      || b.candidate.confidence - a.candidate.confidence
      || a.position - b.position)
    .slice(0, max)
    .map(({ candidate }) => candidate);
}

/** Splits findings into batches of the same files, so repeats of one problem land in the same batch. */
function batches(candidates: Candidate[]): Candidate[][] {
  const byFile = new Map<string, Candidate[]>();
  for (const candidate of candidates) byFile.set(candidate.file, [...(byFile.get(candidate.file) ?? []), candidate]);
  const result: Candidate[][] = [];
  for (const group of byFile.values()) {
    const last = result.at(-1);
    if (last && last.length + group.length <= VERIFY_BATCH) last.push(...group);
    else for (let index = 0; index < group.length; index += VERIFY_BATCH) result.push(group.slice(index, index + VERIFY_BATCH));
  }
  return result;
}

/** Everything a later analysis of misses needs, written as swarm.json beside the findings file. */
interface Trace {
  settings: SwarmSettings & { model: string; verifier: string };
  coverage?: { completed: number; planned: number };
  incremental?: { reused: number; prepared: number; saved: boolean };
  chunks: Array<{ id: string; where: string; units: Array<{ path: string; hunks: Array<[number, number]> }>; symbols: string[]; mentions: Record<string, number> }>;
  agents: Array<{ caller: string; tasks: string[]; status: "ok" | "empty" | "failed" | "skipped"; completion?: Completion; reused?: true; attempts: number; errors: string[]; ms: number; submitted: number; kept: number; checked: unknown[] }>;
  /** mergedInto is the proposal the word-based merge kept instead; groupedInto is the finding the model merge kept instead. */
  proposals: Array<Candidate & { caller: string; mergedInto: string | null; groupedInto: string | null; findingId: string | null }>;
  merges: MergeResult["batches"];
  verification: Array<{ findingId: string; batch: number; ballots: Array<{ voter: string; verdict: string | null; reason: string | null; duplicateOf: string | null }>; result: Verdict; kept: boolean }>;
  final: Array<{ findingId: string; rank: number; file: string; startLine: number; endLine: number; severity: string; kind: string; title: string; support: number; from: string[] }>;
  cutByCap: string[];
  /** setupMs is the time spent cutting the diff and gathering context, before any agent starts. */
  timing: { setupMs: number; reviewMs: number; mergeMs: number; verifyMs: number; totalMs: number };
  /** Model calls sent a second time because the first was slow. */
  hedged: number;
  /** Every model call: who made it, when it started and how long it took, and how much it reasoned and wrote. */
  calls: Array<{ caller: string; startMs: number; ms: number; ok: boolean; reasoningChars: number; outputChars: number; forced: boolean; provider: string | null }>;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function swarmReview(config: Config, chat: Chat, log: (message: string) => void): Promise<ReviewOutcome> {
  const settings = swarmSettings(process.env);
  log(`swarm settings: ${describeSwarm(settings)}`);
  const trace: Trace = {
    settings: { ...settings, model: config.models[0]!, verifier: config.verifierModel },
    chunks: [], agents: [], proposals: [], merges: [], verification: [], final: [], cutByCap: [], timing: { setupMs: 0, reviewMs: 0, mergeMs: 0, verifyMs: 0, totalMs: 0 }, hedged: 0, calls: [],
  };
  const started = Date.now();
  // The trace is for analysis only, so failing to write it never fails the review. It is
  // written after each phase too, so a run the benchmark kills still leaves what it did.
  const save = async (): Promise<void> => {
    trace.timing.totalMs = Date.now() - started;
    await writeFile(join(dirname(config.outPath), "swarm.json"), `${JSON.stringify(trace)}\n`).catch((error) => log(`could not write swarm.json: ${describe(error)}`));
  };
  try {
    return await swarm(config, chat, log, settings, trace, save);
  } catch (error) {
    if (trace.coverage && error instanceof Error) Object.assign(error, { coverage: trace.coverage });
    throw error;
  } finally {
    await save();
  }
}

async function swarm(config: Config, baseChat: Chat, log: (message: string) => void, settings: SwarmSettings, trace: Trace, save: () => Promise<void>): Promise<ReviewOutcome> {
  const started = Date.now();
  const target = settings.target ? Math.min(settings.target * 1000, config.budgetMs) : 0;
  // With a limit, the deadlines and cut-offs come from the limit, so a slow call is not lost at
  // the target, while agents are still told the target and slow calls are resent as soon.
  const limit = settings.limit ? Math.min(settings.limit * 1000, config.budgetMs) : target;
  const reasoning = settings.effort !== "none";
  const pace = target ? { ...fastPace(limit / 1000, reasoning), hedgeMs: fastPace(target / 1000, reasoning).hedgeMs } : NORMAL_PACE;
  const checked = Boolean(settings.profile);
  const available = checked && !settings.limit ? config.budgetMs : limit || config.budgetMs;
  const reviewDeadline = started + available * pace.reviewShare;
  let finishDeadline = started + available * pace.finishShare;
  const model = config.models[0]!;
  const run = pool(settings.concurrency);
  // Reserve a share of the remaining phase for each wave still in the queue.
  // Recompute when a slot opens so fast jobs leave time for slower ones.
  const slotDeadline = (deadline: number, pending: number): number => {
    if (!checked) return deadline;
    const now = Date.now();
    return now + Math.floor((deadline - now) / Math.ceil(pending / settings.concurrency));
  };
  const hedges = { count: 0 };
  const groupHashes = new Map<string, string>();
  // Each call is timed for the trace, so a slow review shows which calls were slow and why.
  const timed: Chat = async (request) => {
    const callStarted = Date.now();
    const record = { caller: request.caller ?? "", startMs: callStarted - started, ms: 0, ok: false, reasoningChars: 0, outputChars: 0, forced: Boolean(request.forceTool), provider: null as string | null };
    trace.calls.push(record);
    try {
      if (request.caller && (checked || process.env.RB_CONFIG_CACHE_AWARE === "on")) {
        let cacheGroup = groupHashes.get(request.caller);
        if (!cacheGroup) {
          const prompt = request.messages[1]?.content ?? "";
          const prefix = request.tools.at(-1)?.function.name === "submit_review" ? reviewerPrefix(prompt) : prompt;
          cacheGroup = createHash("sha256").update(JSON.stringify([request.model, request.messages[0], request.tools, prefix])).digest("hex");
          groupHashes.set(request.caller, cacheGroup);
        }
        request = { ...request, cacheGroup };
      }
      const reply = await baseChat({ ...request, ...(settings.effort ? { effort: settings.effort } : {}), extraBody: { ...request.extraBody, ...routingBody(settings) } });
      record.ok = true;
      record.provider = reply.provider ?? null;
      record.reasoningChars = Array.isArray(reply.reasoning_details)
        ? reply.reasoning_details.reduce((sum: number, item: { text?: unknown }) => sum + (typeof item?.text === "string" ? item.text.length : 0), 0) : 0;
      record.outputChars = (reply.content?.length ?? 0) + (reply.tool_calls ?? []).reduce((sum, call) => sum + call.function.arguments.length, 0);
      return reply;
    } finally {
      record.ms = Date.now() - callStarted;
    }
  };
  const chat = settings.hedge ? hedge(timed, pace.hedgeMs || pace.callTimeoutMs / 2, hedges) : timed;
  const fastSeconds = target ? Math.round(target / 1000) : 0;
  const agentBudget = (deadline: number, pace: Pace) => {
    if (!checked) return { attemptTimeoutMs: pace.callTimeoutMs, ...(pace.wrapUpMs === null ? {} : { wrapUpMs: pace.wrapUpMs }) };
    const remaining = Math.max(0, deadline - Date.now());
    return { attemptTimeoutMs: remaining, wrapUpMs: Math.min(pace.wrapUpMs ?? WRAP_UP_MS, Math.floor(remaining / 4)) };
  };

  const workspace = new Workspace(config.repoDir, config.diffPath, config.base);
  const [pr, diff, rules, prior] = await Promise.all([loadPullRequest(config), workspace.diff(), loadRules(workspace), loadPrior(config.priorJsonPath, log)]);
  // The maintainer's decisions on earlier reviews go to the verifiers, which drop a finding
  // that repeats a decided one unless the code gives a reason to raise it again.
  const decisions = prior?.entries.length ? prior : null;
  const changed = parseDiff(diff);
  const positions: HunkPositions | undefined = checked ? new Map() : undefined;
  const files = splitDiff(diff, positions);
  const chunks = chunk(units(files), settings.chunks);
  const shared = sharedSection(pr, changed, rules);
  const headFile = (path: string): Promise<string | null> => workspace.headFile(path);
  const incremental = await openIncremental(config, settings, { shared, pr, rules, prior, diff, chunks }, log);
  if (incremental) trace.incremental = incremental.stats;
  const search = (kind: "mentions" | "definitions", names: string[]) => {
    const find = kind === "mentions" ? findMentions : findDefinitions;
    return incremental
      ? incremental.prepare(kind, names, headFile, (incomplete) => find(config.repoDir, names, incomplete))
      : find(config.repoDir, names);
  };
  const mentions = await search("mentions", [...new Set(chunks.flatMap(chunkSymbols))]);
  const lines = positions && evidenceLines(diff, headFile, files, positions);
  const rich = settings.context === "rich" ? {
    headFile, baseFile: (path: string) => workspace.baseFile(path), mentions,
    definitions: await search("definitions", [...new Set(chunks.flatMap(calledNames))]),
    allFiles: await workspace.allFiles(MAX_INDEXED_FILES),
  } : null;

  const chunkTasks = CHUNK_TASKS.filter((task) => settings.tasks.includes(task.name));
  const globalTasks = GLOBAL_TASKS.filter((task) => settings.tasks.includes(task.name));
  const jobs: Array<{ piece?: Chunk; caller: string; tasks: SwarmTask[]; prompt: (fast: boolean) => Promise<string>; turns: (fast: boolean) => number; evidence?: EvidenceIndex | undefined }> = [];
  for (const piece of chunks) {
    const where = describeChunk(piece);
    log(`chunk ${piece.id}: ${where}`);
    const symbols = chunkSymbols(piece);
    trace.chunks.push({
      id: piece.id, where, symbols,
      units: piece.units.map((unit) => ({ path: unit.path, hunks: unit.hunks.map((hunk): [number, number] => [hunk.start, hunk.end]) })),
      mentions: Object.fromEntries(symbols.map((name) => [name, mentions.get(name)?.length ?? 0])),
    });
    const evidence = evidenceEnabled() ? new EvidenceIndex(config) : undefined;
    const context = Promise.all([
      chunkContext(piece, headFile, mentions, evidence),
      rich && richContext(piece, rich, evidence),
    ]).then((parts) => [...parts, evidence?.render()].filter(Boolean).join("\n\n"));
    const groups = settings.split === "task" ? chunkTasks.map((task) => [task]) : chunkTasks.length ? [chunkTasks] : [];
    for (const tasks of groups) {
      const turns = (fast: boolean) => Math.min(config.maxTurns, fast ? fastPace(fastSeconds).chunkTurns : NORMAL_PACE.chunkTurns * tasks.length);
      jobs.push({ piece, caller: `${piece.id}/${tasks.length > 1 ? "all" : tasks[0]!.name}`, tasks, turns, evidence, prompt: async (fast) => chunkPrompt(shared, tasks, turns(fast), where, await context, fast && !checked ? fastSeconds : 0) });
    }
  }
  for (const task of globalTasks) {
    const turns = (fast: boolean) => Math.min(config.maxTurns, fast ? fastPace(fastSeconds).globalTurns : NORMAL_PACE.globalTurns);
    jobs.push({ caller: `global/${task.name}`, tasks: [task], turns, prompt: async (fast) => globalPrompt(shared, task, turns(fast), diff, fast && !checked ? fastSeconds : 0) });
  }
  // Copies get the same prompt and run independently; the merge folds what they agree on.
  const originals = [...jobs];
  for (let copy = 2; copy <= settings.copies; copy += 1) jobs.push(...originals.map((job) => ({ ...job, caller: `${job.caller}/${copy}` })));
  if (checked) trace.coverage = { completed: 0, planned: jobs.length };
  trace.timing.setupMs = Date.now() - started;
  log(`swarm: ${chunks.length} chunk(s), ${jobs.length} agent(s) with ${model}, set up in ${Math.round(trace.timing.setupMs / 1000)}s`);

  const context: ReviewContext = { diffInPrompt: diffInPrompt(diff), readers: [] };
  type Job = (typeof jobs)[number];
  /** Runs one agent to `deadline` at `agentPace`, and records it in the trace. */
  const runJob = (job: Job, phaseDeadline: number, agentPace: Pace, fast: boolean, pending: number) => run(async () => {
    const agentStarted = Date.now();
    const deadline = slotDeadline(phaseDeadline, pending);
    const entry: Trace["agents"][number] = { caller: job.caller, tasks: job.tasks.map((task) => task.name), status: "failed", attempts: 0, errors: [], ms: 0, submitted: 0, kept: 0, checked: [] };
    if (checked) entry.completion = "failed";
    trace.agents.push(entry);
    const normalize = { seat: job.caller, repoDir: config.repoDir, changed, headFile, log };
    const steps = job.tasks.reduce((sum, task) => sum + task.steps.length, 0);
    const visible = lines?.(job);
    const progress = visible ? reviewProgress(steps, normalize, visible) : null;
    try {
      if (deadline - Date.now() < (checked ? 1_000 : agentPace.minStartMs)) {
        entry.status = "skipped";
        if (checked) entry.completion = "incomplete";
        throw new Error("skipped: too little review time was left when its turn came");
      }
      const prompt = await job.prompt(fast) + (checked ? `\n\n${coverageInstructions(steps, fast)}` : "");
      // Bind reuse to the complete rendered prompt and the original task/copy.
      // Re-run the live completion checks in isolation before accepting saved work.
      const key = incremental && job.piece ? createHash("sha256").update(JSON.stringify([
        model, SWARM_SYSTEM, readTools, submitCheckedReview, prompt,
      ])).digest("hex") : "";
      if (incremental && job.piece && trace.coverage && visible) {
        const saved = incremental.resume(job.piece, job.caller, key, job.evidence);
        if (saved) {
          const restored = reviewProgress(steps, normalize, visible);
          try {
            const findings = saved.findings.map((item) => ({ ...item, start_line: item.startLine, end_line: item.endLine }));
            await restored.checkSubmission({ checked: saved.checked, findings }, false);
            if (JSON.stringify(restored.candidates) === JSON.stringify(saved.findings)) {
              const candidates = restored.candidates;
              entry.reused = true;
              entry.status = candidates.length ? "ok" : "empty";
              entry.completion = candidates.length ? "completed_with_findings" : "completed_clean";
              entry.submitted = entry.kept = candidates.length;
              entry.checked = restored.checked;
              trace.coverage.completed++;
              incremental.stats.reused++;
              incremental.remember(job.piece, job.caller, key, job.evidence, entry.checked, candidates);
              log(job.caller + ": resumed checked coverage, " + candidates.length + " proposal(s) for verification");
              return candidates;
            }
          } catch {
            // A stale or invalid checklist never counts as coverage.
          }
        }
      }
      for (;;) {
        entry.attempts += 1;
        progress?.beginAttempt();
        const caller = entry.attempts > 1 ? `${job.caller}#${entry.attempts}` : job.caller;
        try {
          const seatWorkspace = new Workspace(config.repoDir, config.diffPath, config.base);
          context.readers.push({ caller, reads: seatWorkspace.reads });
          let accepted = 0;
          const submission = await runAgent({
            evidence: job.evidence,
            chat, model, system: SWARM_SYSTEM, prompt, workspace: seatWorkspace,
            submit: progress ? submitCheckedReview : fast ? submitFastReview : submitSwarmReview,
            deadline, maxTurns: job.turns(fast), log, caller, ...agentBudget(deadline, agentPace),
            ...(progress ? { checkSubmission: async (value: Record<string, unknown>, truncated: boolean) => {
              await progress.checkSubmission(value, truncated, seatWorkspace.reads);
              accepted++;
            } } : {}),
            // A fast agent is asked to hand in findings from its context first, so being cut off later loses little.
            ...(fast && settings.profile !== "economy" ? { secondLook: checked ? CHECKED_SECOND_LOOK : FAST_SECOND_LOOK } : {}),
          });
          const candidates = progress?.candidates ?? await normalizeCandidates(submission.findings, normalize);
          entry.status = candidates.length ? "ok" : "empty";
          entry.submitted = progress?.submitted ?? (Array.isArray(submission.findings) ? submission.findings.length : 0);
          entry.kept = candidates.length;
          entry.checked = progress?.checked ?? (Array.isArray(submission.checked) ? submission.checked : []);
          if (trace.coverage) {
            entry.completion = candidates.length ? "completed_with_findings" : "completed_clean";
            trace.coverage.completed++;
          }
          log(`${job.caller}: ${candidates.length} finding(s), ${entry.checked.length} item(s) checked`);
          // A tool read, repair, retry, hedge or shortened second look adds
          // inputs or uncertainty outside the initial rich context.
          if (incremental && job.piece && entry.attempts === 1 && !seatWorkspace.reads.length) {
            const calls = trace.calls.filter((call) => call.caller === caller);
            const expected = fast && settings.profile !== "economy" ? 4 : 1;
            if (calls.length === expected && accepted === expected && calls.every((call) => call.ok && !call.forced)) {
              incremental.remember(job.piece, caller, key, job.evidence, entry.checked, candidates);
            }
          }
          return candidates;
        } catch (error) {
          entry.errors.push(describe(error));
          if (progress) {
            entry.checked = progress.checked;
            entry.kept = progress.candidates.length;
            entry.submitted = progress.submitted;
            entry.completion = error instanceof SubmissionProblem ? error.completion
              : error instanceof ModelError && error.status === 408 ? "incomplete" : "failed";
            if (!recoverable(error)) throw error;
          }
          // One more try in a new conversation, since most failures are a stalled or refused call, not the task.
          if (entry.attempts >= 2 || deadline - Date.now() < (progress ? 1_000 : agentPace.minRetryMs)) throw error;
          log(`${job.caller} failed, trying once more: ${describe(error)}`);
        }
      }
    } finally {
      entry.ms = Date.now() - agentStarted;
    }
  });

  const outcomes = await Promise.allSettled(jobs.map((job, index) => runJob(job, reviewDeadline, pace, target > 0, jobs.length - index)));
  // A fast review that lost most of its agents runs them again at the normal pace. It misses
  // its target on this pull request rather than hand in a review that is mostly blind. An agent
  // that found nothing counts as lost here, because a fast agent cut off early also hands in nothing.
  const lost = outcomes.flatMap((outcome, index) => outcome.status === "rejected" || !outcome.value.length ? [index] : []);
  if (!checked && target && lost.length * 2 > jobs.length) {
    const normalDeadline = started + config.budgetMs * NORMAL_PACE.reviewShare;
    finishDeadline = Math.max(finishDeadline, started + config.budgetMs * NORMAL_PACE.finishShare);
    log(`swarm: ${lost.length} of ${jobs.length} agent(s) missed the target; running them again at the normal pace`);
    const again = await Promise.allSettled(lost.map((index) => runJob(jobs[index]!, normalDeadline, NORMAL_PACE, false, lost.length)));
    lost.forEach((index, position) => { outcomes[index] = again[position]!; });
  }

  const proposals: Candidate[] = [];
  let succeeded = 0;
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.status === "fulfilled") {
      succeeded += 1;
      proposals.push(...outcome.value);
    } else {
      log(`${jobs[index]!.caller} failed: ${describe(outcome.reason)}`);
    }
  }
  trace.timing.reviewMs = Date.now() - started;
  trace.hedged = hedges.count;
  await save();
  if (checked && succeeded !== jobs.length) {
    // Preserve the completed reviewers' proposals for diagnosis. No checks or
    // published findings can represent the whole change until every job finishes.
    trace.proposals = proposals.map((candidate) => ({
      ...candidate, caller: candidate.seat, mergedInto: null, groupedInto: null, findingId: null,
    }));
    throw new Error(`incomplete coverage: ${succeeded} of ${jobs.length} swarm agents completed`);
  }
  // An empty list would claim the change is clean, so a run where no agent finished must fail instead.
  if (!succeeded) throw new Error("no swarm agent completed");
  // A review missing most of its agents is mostly blind. On the first attempt, fail so the
  // benchmark retries; a later attempt keeps what it has rather than fail the whole run.
  if (succeeded * 2 < jobs.length && config.attempt < 2) throw new Error(`only ${succeeded} of ${jobs.length} swarm agents completed`);
  log(`swarm: ${succeeded} of ${jobs.length} agent(s) finished, ${proposals.length} finding(s) proposed`);

  // Ids from different agents are long, so each merged finding gets a short one before verification.
  const mergedInto = new Map<string, string>();
  const merged = dedupe(proposals, (dropped, kept) => mergedInto.set(dropped.id, kept.id));
  const findingIds = new Map(merged.map((candidate, index) => [candidate.id, `f${index + 1}`]));
  // A finding kept at first can lose its place to a later one, so follow the chain to the survivor.
  const survivorOf = (id: string): string => {
    let current = id;
    for (let hops = 0; mergedInto.has(current) && hops < proposals.length; hops += 1) current = mergedInto.get(current)!;
    return current;
  };
  trace.proposals = proposals.map((candidate) => ({
    ...candidate, caller: candidate.seat,
    mergedInto: mergedInto.has(candidate.id) ? survivorOf(candidate.id) : null,
    groupedInto: null,
    findingId: findingIds.get(survivorOf(candidate.id)) ?? null,
  }));
  let survivors = merged.map((candidate) => ({ ...candidate, id: findingIds.get(candidate.id)! }));
  log(`word merge kept ${survivors.length} of ${proposals.length} finding(s)`);

  let verified = false;
  const decided: DecidedRepeat[] = [];
  const verifyStarted = Date.now();
  if (config.verify !== "off" && settings.votes > 0 && survivors.length && (checked || finishDeadline - Date.now() >= pace.minVerifyMs)) {
    const groups = batches(survivors);
    const voters = groups.length * settings.votes;
    if (trace.coverage) trace.coverage.planned += voters;
    // A one-turn verifier cannot read files, so it is shown the code around each finding,
    // and with rich context also where the names each finding mentions are used.
    const evidenceMentions = rich && settings.evidence && pace.verifyTurns === 1
      ? await findMentions(config.repoDir, [...new Set(survivors.flatMap((candidate) => namesInFinding(`${candidate.title} ${candidate.detail}`)))])
      : null;
    const prompts = await Promise.all(groups.map(async (group) => {
      const base = verifierPrompt(pr, changed, diff, group, decisions) + (checked
        ? `\n\nReturn one verdict with a short reason for each id: ${group.map(({ id }) => id).join(", ")}. Use uncertain when evidence is insufficient. Never skip an id.`
        : "");
      if (pace.verifyTurns > 1) return base;
      const index = evidenceEnabled() ? new EvidenceIndex(config) : undefined;
      const snippets = await Promise.all(group.map(async (candidate) => {
        const text = await headFile(candidate.file);
        if (text === null) return null;
        const first = Math.max(1, candidate.startLine - SNIPPET_LINES);
        const last = candidate.endLine + SNIPPET_LINES;
        if (index) {
          index.add("head", candidate.file, text, first, last, `finding ${candidate.id}`);
          return null;
        }
        return { id: candidate.id, file: candidate.file, first, last, text: numbered(text, first, last) };
      }));
      const evidence = evidenceMentions ? await findingEvidence(group, evidenceMentions, headFile, index) : "";
      return [base, snippetsSection(snippets.filter((snippet) => snippet !== null), index?.render() ?? evidence)].join("\n\n");
    }));
    type Ballot = { voter: string; verdicts: Verdict[]; reasons: Map<string, string> };
    const ballots = await Promise.all(groups.map((group, batch) => Promise.all(
      Array.from({ length: settings.votes }, (_, vote) => run(async (): Promise<Ballot> => {
        // Named "verifier" so the coverage script counts these as checkers, not reviewers.
        const voter = `verifier/b${batch + 1}v${vote + 1}`;
        const deadline = slotDeadline(finishDeadline, voters - batch * settings.votes - vote);
        if (deadline - Date.now() < (checked ? 1_000 : pace.minVerifyMs)) {
          log(`${voter} skipped: too little time was left when its turn came`);
          return { voter, verdicts: [], reasons: new Map() };
        }
        for (let attempt = 1; ; attempt++) {
          const caller = attempt === 1 ? voter : `${voter}#${attempt}`;
          const verifierWorkspace = new Workspace(config.repoDir, config.diffPath, config.base);
          context.readers.push({ caller, reads: verifierWorkspace.reads });
          try {
            const submission = await runAgent({
              chat, model: config.verifierModel, system: SWARM_VERIFIER_SYSTEM, prompt: prompts[batch]!,
              workspace: verifierWorkspace, submit: decisions ? submitVerdictsWithPrior : submitVerdicts,
              deadline, maxTurns: Math.min(config.maxTurns, pace.verifyTurns), log, caller, ...agentBudget(deadline, pace),
              ...(checked ? { checkSubmission: checkBallot(group, decisions?.entries.length ?? 0) } : {}),
            });
            const reasons = new Map<string, string>();
            for (const item of Array.isArray(submission.verdicts) ? submission.verdicts : []) {
              if (item && typeof item.id === "string" && typeof item.reason === "string") reasons.set(item.id, item.reason);
            }
            if (trace.coverage) trace.coverage.completed++;
            return { voter, verdicts: parseVerdicts(submission.verdicts), reasons };
          } catch (error) {
            log(`${caller} failed: ${describe(error)}`);
            if (!checked || attempt >= 2 || !recoverable(error) || deadline - Date.now() < 1_000) {
              return { voter, verdicts: [], reasons: new Map() };
            }
          }
        }
      })),
    )));
    const verdicts = groups.flatMap((group, batch) => tally(group.map((candidate) => candidate.id), ballots[batch]!.map((ballot) => ballot.verdicts)));
    const before = survivors;
    survivors = applyVerdicts(survivors, verdicts, config.verify === "strict");
    for (const candidate of before) {
      const verdict = verdicts.find((item) => item.id === candidate.id);
      if (verdict?.verdict !== "rejected" && repeatsDecided(verdict)) decided.push({ file: candidate.file, title: candidate.title, repeatOf: verdict!.repeatOf! });
    }
    const keptIds = new Set(survivors.map((candidate) => candidate.id));
    const results = new Map(verdicts.map((verdict) => [verdict.id, verdict]));
    groups.forEach((group, batch) => {
      for (const candidate of group) {
        trace.verification.push({
          findingId: candidate.id, batch: batch + 1, result: results.get(candidate.id)!, kept: keptIds.has(candidate.id),
          ballots: ballots[batch]!.map(({ voter, verdicts: cast, reasons }) => {
            const verdict = cast.find((item) => item.id === candidate.id);
            return { voter, verdict: verdict?.verdict ?? null, reason: reasons.get(candidate.id) ?? null, duplicateOf: verdict?.duplicateOf ?? null };
          }),
        });
      }
    });
    verified = ballots.some((group) => group.some((ballot) => ballot.verdicts.length));
    log(`verification kept ${survivors.length} of ${before.length} finding(s)`);
  } else if (survivors.length) {
    log("verification skipped");
  }
  trace.timing.verifyMs = Date.now() - verifyStarted;
  trace.hedged = hedges.count;
  if (trace.coverage && trace.coverage.completed !== trace.coverage.planned) {
    throw new Error(`incomplete verification: ${trace.coverage.completed - jobs.length} of ${trace.coverage.planned - jobs.length} ballots completed`);
  }

  // Repeats are folded only among the findings the verifiers kept, and only when more are
  // left than the cap. Each finding is verified on its own first, so a group never stands or
  // falls on one member's votes, and a review under the cap keeps every finding it found.
  const mergeStarted = Date.now();
  if (settings.merge && survivors.length > config.maxFindings) {
    const mergeDeadline = Math.min(Date.now() + pace.mergeMs, finishDeadline);
    if (mergeDeadline - Date.now() >= Math.min(30_000, pace.mergeMs / 2)) {
      const result = await mergeRepeats(survivors, {
        chat, model, deadline: mergeDeadline, attemptTimeoutMs: pace.callTimeoutMs, run, log,
      });
      trace.merges = result.batches;
      for (const proposal of trace.proposals) {
        const kept = proposal.findingId ? result.into.get(proposal.findingId) : undefined;
        if (kept) {
          proposal.groupedInto = kept;
          proposal.findingId = kept;
        }
      }
      log(`model merge kept ${result.kept.length} of ${survivors.length} finding(s)`);
      survivors = result.kept;
    } else {
      log("model merge skipped: too little time is left");
    }
  }
  trace.timing.mergeMs = Date.now() - mergeStarted;
  trace.hedged = hedges.count;
  if (hedges.count) log(`swarm: ${hedges.count} slow call(s) sent again`);
  // How many agents reported each finding, counting an agent's retry as the same agent.
  const support = new Map<string, number>();
  for (const candidate of survivors) {
    support.set(candidate.id, new Set(trace.proposals.filter((proposal) => proposal.findingId === candidate.id).map((proposal) => proposal.caller)).size);
  }
  await save();

  const ranked = rankBySupport(survivors, support, config.maxFindings);
  const rankedIds = new Set(ranked.map((candidate) => candidate.id));
  trace.cutByCap = survivors.filter((candidate) => !rankedIds.has(candidate.id)).map((candidate) => candidate.id);
  trace.final = ranked.map((candidate, index) => ({
    findingId: candidate.id, rank: index + 1, file: candidate.file, startLine: candidate.startLine, endLine: candidate.endLine,
    severity: candidate.severity, kind: candidate.kind, title: candidate.title, support: support.get(candidate.id) ?? 1,
    from: trace.proposals.filter((proposal) => proposal.findingId === candidate.id).map((proposal) => proposal.id),
  }));
  if (incremental && trace.coverage) {
    await incremental.save({
      coverage: trace.coverage,
      checks: trace.agents.map(({ caller, checked }) => ({ caller, checked: createHash("sha256").update(JSON.stringify(checked)).digest("hex") })),
      proposals: trace.proposals,
      dispositions: trace.verification.map(({ findingId, result, kept }) => ({ findingId, result, kept })),
    });
  }
  // In agent mode each message starts with how severe the finding is and how many checks
  // confirmed it, so the agent reading a long list can choose what to act on first.
  const checks = new Map(trace.verification.map((entry) => [entry.findingId, entry.ballots.filter((ballot) => ballot.verdict !== null)]));
  const label = (candidate: Candidate): string => {
    const cast = checks.get(candidate.id) ?? [];
    const confirmed = cast.filter((ballot) => ballot.verdict === "confirmed").length;
    return `[${candidate.severity} severity, ${cast.length ? `confirmed by ${confirmed} of ${cast.length} checks` : "not checked"}] `;
  };
  const counts = ranked.map((candidate) => {
    const cast = checks.get(candidate.id) ?? [];
    return cast.length ? { confirmed: cast.filter((ballot) => ballot.verdict === "confirmed").length, cast: cast.length } : null;
  });
  return {
    findings: ranked.map((candidate) => {
      const output = toOutput(candidate, config.agent);
      return config.mode === "agent" ? { ...output, message: label(candidate) + output.message } : output;
    }),
    ranked, proposed: proposals.length, verified, fit: null, context, decided,
    checks: counts,
    confirmedFindings: counts.filter((check) => check && check.confirmed * 2 > check.cast).length,
    ...(trace.coverage ? { coverage: trace.coverage } : {}),
  };
}
