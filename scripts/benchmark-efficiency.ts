// Offline by design. Run two real swarm implementations with the same stand-in
// model and Git trees, or compare two existing runs without opening transcripts.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { countLines } from "../src/findings.ts";
import type { Chat } from "../src/llm.ts";
import { diffInPrompt } from "../src/prompts.ts";
import { Workspace } from "../src/tools.ts";
import { chunk, splitDiff, units, type FileDiff, type HunkPositions } from "../experiments/prototypes/swarm/chunks.ts";
import { swarmSettings } from "../experiments/prototypes/swarm/review.ts";

export const UPSTREAM = "d0302b8df450ae90aaa2ade50bb7d1debeaf893c";
const ROOT = resolve(import.meta.dirname, "..");

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

interface Change {
  base: string;
  head: string;
  title: string;
  pr: number | null;
}

function* history(repo: string, ref: string, prsOnly: boolean): Generator<Change> {
  for (let skip = 0; ; skip += 100) {
    const page = git(repo, "log", "--first-parent", "--format=%H%x09%P%x09%s", "--max-count=100", `--skip=${skip}`, ref);
    if (!page) return;
    for (const line of page.trimEnd().split("\n")) {
      const [head, parents, ...subject] = line.split("\t");
      if (!head || !parents) continue;
      const base = parents.split(" ")[0]!;
      const title = subject.join("\t");
      const number = title.match(/\(#(\d+)\)$/)?.[1] ?? title.match(/^Merge pull request #(\d+)\b/)?.[1];
      if (prsOnly && !number) continue;
      if (git(repo, "diff", "--name-only", base, head, "--", "evals/cases/")) continue;
      yield { base, head, title, pr: number ? Number(number) : null };
    }
  }
}

/** Common user message bytes within a chunk or the whole-change group.
 * The first reviewer in a cold group must populate the prefix. */
export function prefixes(prompts: Map<string, Buffer>) {
  const groups = new Map<string, Buffer[]>();
  for (const [caller, bytes] of prompts) {
    const key = caller.split("/")[0]!;
    const group = groups.get(key) ?? [];
    group.push(bytes);
    groups.set(key, group);
  }
  return [...groups].map(([group, entries]) => {
    const first = entries[0]!;
    let common = first.length;
    for (const other of entries.slice(1)) {
      let at = 0;
      while (at < common && first[at] === other[at]) at++;
      common = at;
    }
    const reviewers = entries.length;
    return {
      group, reviewers, initialBytes: entries.reduce((total, prompt) => total + prompt.length, 0),
      prefixBytes: reviewers > 1 ? common : 0, reusableBytes: common * (reviewers - 1),
    };
  }).sort((a, b) => a.group.localeCompare(b.group, "en"));
}

interface Trace {
  settings?: { model: string; verifier: string };
  agents: { caller: string; status: string; completion?: string; attempts: number }[];
  verification: { findingId: string; ballots: { voter: string; verdict: string | null }[] }[];
  final?: { findingId: string }[];
}

function coverage(trace: Trace) {
  const last = new Map(trace.agents.map((agent) => [agent.caller, agent.completion ?? agent.status]));
  const completed = [...last.values()].filter((status) => ["ok", "empty", "completed_clean", "completed_with_findings"].includes(status)).length;
  const voters = trace.verification.map(({ ballots }) => new Set(ballots.filter((b) => b.verdict).map((b) => b.voter)).size);
  return {
    scheduled: last.size, completed,
    retries: trace.agents.reduce((n, agent) => n + Math.max(1, agent.attempts), 0) - last.size,
    candidatesChecked: voters.filter(Boolean).length, independentVotes: voters.reduce((sum, count) => sum + count, 0),
    checkedByMultiple: voters.filter((count) => count >= 2).length,
  };
}

// Only the pinned upstream tree and this engine are imported. Code in the
// corpus is input, including when --repo points at a different local project.
async function engine(directory: string) {
  const url = (name: string) => pathToFileURL(join(directory, name)).href;
  const { swarmReview }: typeof import("../experiments/prototypes/swarm/review.ts") = await import(url("experiments/prototypes/swarm/review.ts"));
  const { loadConfig }: typeof import("../src/config.ts") = await import(url("src/config.ts"));
  const tasks: typeof import("../experiments/prototypes/swarm/tasks.ts") = await import(url("experiments/prototypes/swarm/tasks.ts"));
  return { swarmReview, loadConfig, tasks: [...tasks.CHUNK_TASKS, ...tasks.GLOBAL_TASKS] };
}

interface Input {
  repo: string;
  directory: string;
  change: Change;
  number: number;
  nwo: string;
  file: string;
  line: number;
  locations: Map<string, string>;
  readDiff: number | null;
  finding: boolean;
}

async function replay(code: Awaited<ReturnType<typeof engine>>, input: Input, profile: string) {
  const { repo, directory, change, file, line } = input;
  // Both engines use their default policy in the ordering comparison. Keep
  // their output paths distinct so one trace can never stand in for the other.
  if (profile === "legacy" || profile === "unprofiled") delete process.env.RB_CONFIG_PROFILE;
  else process.env.RB_CONFIG_PROFILE = profile;
  const out = join(directory, profile, change.head);
  mkdirSync(out, { recursive: true });
  const config = code.loadConfig({
    ...process.env, RB_NWO: input.nwo, RB_PR_NUMBER: String(change.pr ?? input.number), RB_BASE: change.base, RB_HEAD: change.head,
    RB_REPO: repo, RB_DIFF: join(directory, "diff.patch"), RB_PR_JSON: join(directory, "pr.json"),
    RB_PRIOR_JSON: join(directory, "none"), RB_OUT: join(out, "findings.json"), RB_CONFIG_MODEL: "offline",
    RB_CONFIG_SWARM: "on", RB_MODEL_BASE_URL: "https://models.example.test/v1", MODEL_API_KEY: "offline",
  });

  const prompts = new Map<string, Buffer>();
  let calls = 0;
  let inputBytes = 0;
  let outputBytes = 0;
  const chat: Chat = async ({ caller, tools, messages }) => {
    calls++;
    inputBytes += Buffer.byteLength(JSON.stringify({ messages, tools }));
    let name = tools.at(-1)!.function.name;
    let submission: object;
    if (name === "submit_verdicts") {
      submission = { verdicts: [{ id: "f1", verdict: "confirmed", reason: "Simulated check of changed line", duplicate_of: null }] };
    } else {
      if (!caller || name !== "submit_review") throw new Error("Unexpected benchmark request");
      const task = code.tasks.find((task) => task.name === caller.split("/")[1]);
      if (!task) throw new Error("Unexpected benchmark task");
      if (!prompts.has(caller)) prompts.set(caller, Buffer.from(messages[1]!.content!));
      const group = caller.split("/")[0]!;
      const location = input.locations.get(group);
      if (!location) throw new Error("Missing benchmark checklist location");
      if (group === "global" && input.readDiff && !messages.some((m) => m.role === "assistant")) {
        name = "read_diff";
        submission = { start_line: input.readDiff, line_count: 10 };
      } else {
        const checked = task.steps.map((step, index) => `${location} reviewed ${step.slice(0, 48)} (${index + 1})`);
        const report = input.finding && caller === "global/risk" && !messages.some((m) => m.tool_calls?.some((call) => call.function.name === name));
        submission = {
          findings: report ? [{
            file, start_line: line, end_line: line, severity: "high", kind: "defect", confidence: 0.9,
            title: "Simulated missing guard", detail: "This is a synthetic finding for testing verifier routing.",
          }] : [], checked,
        };
      }
    }
    const args = JSON.stringify(submission);
    outputBytes += Buffer.byteLength(args);
    return { role: "assistant", tool_calls: [{ id: "1", type: "function", function: { name, arguments: args } }] };
  };
  const review = await code.swarmReview(config, chat, () => {});
  const trace: Trace = JSON.parse(readFileSync(join(out, "swarm.json"), "utf8"));
  const stats = coverage(trace);
  if (stats.scheduled !== stats.completed || stats.scheduled !== prompts.size) throw new Error("Incomplete offline reviewer coverage");
  if (input.finding && (review.findings.length !== 1 || stats.independentVotes !== 3)) throw new Error("Incomplete simulated verification");
  return { calls, inputBytes, outputBytes, ...stats, groups: prefixes(prompts), callers: [...prompts.keys()].sort() };
}

function aggregate(rows: Awaited<ReturnType<typeof replay>>[]) {
  const groups = rows.flatMap((row) => row.groups);
  const initialBytes = groups.reduce((sum, g) => sum + g.initialBytes, 0);
  const commonBytes = groups.reduce((sum, g) => sum + g.prefixBytes * g.reviewers, 0);
  const reusableBytes = groups.reduce((sum, g) => sum + g.reusableBytes, 0);
  const sum = (key: Exclude<keyof (typeof rows)[number], "groups" | "callers">) => rows.reduce((total, row) => total + row[key], 0);
  return {
    groups: groups.length, initialBytes, commonBytes, reusableBytes,
    commonShare: commonBytes / initialBytes, reusableShare: reusableBytes / initialBytes,
    inputBytes: sum("inputBytes"), outputBytes: sum("outputBytes"), calls: sum("calls"),
    scheduled: sum("scheduled"), completed: sum("completed"), retries: sum("retries"),
    candidatesChecked: sum("candidatesChecked"), independentVotes: sum("independentVotes"), checkedByMultiple: sum("checkedByMultiple"),
  };
}

// A hunk may describe a symlink whose target has no readable line at head.
// Keep the raw line too, so a global reviewer can fetch exactly what it cites.
async function citation(workspace: Workspace, positions: HunkPositions, { path, hunks }: FileDiff) {
  const hunk = hunks[0]!;
  const position = positions.get(hunk)!;
  const line = hunk.start;
  const diffLine = position.head[0] ?? position.first + 1;
  const readable = position.head.length > 0 && line > 0 && line <= countLines(await workspace.headFile(path) ?? "");
  const location = readable && path !== "diff" ? `${path}:${line}` : `diff:${diffLine}`;
  return { file: path, line, diffLine, readable, location };
}

async function benchmark(source: string | undefined, reference: string | undefined, count: number, prsOnly: boolean, profile: string, scenario: string) {
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new Error("--count must be 1 to 50");
  if (!["unprofiled", "balanced", "economy", "maximum-quality"].includes(profile)) throw new Error("Unknown profile");
  if (!["clean", "finding"].includes(scenario)) throw new Error("--scenario must be clean or finding");
  // The swarm reads process.env. Isolate it from local settings and avoid
  // remote fetches, checkout hooks and user-defined Git filters.
  for (const key of Object.keys(process.env)) {
    if (/^(RB_|REV_ENGINE_|GIT_)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file",
    GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_TEMPLATE_DIR: "",
  });
  const ref = reference ?? (source ? git(resolve(source), "rev-parse", "HEAD").trim() : UPSTREAM);
  if (!/^[a-f0-9]{7,40}$/i.test(ref)) throw new Error("--ref must be a commit SHA");
  const directory = mkdtempSync(join(tmpdir(), "review-efficiency-"));
  try {
    const repo = join(directory, "repo");
    const old = join(directory, "upstream");
    for (const [from, to] of [[ROOT, old], [resolve(source ?? ROOT), repo]] as const) {
      git(directory, "clone", "--quiet", "--local", "--no-checkout", "--", from, to);
    }
    git(old, "checkout", "--quiet", "--detach", UPSTREAM);
    const before = await engine(old);
    const after = await engine(ROOT);
    const cases = [];
    for (const change of history(repo, ref, prsOnly)) {
      git(repo, "checkout", "--quiet", "--detach", change.head);
      const diff = git(repo, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", change.base, change.head, "--");
      const positions: HunkPositions = new Map();
      const files = splitDiff(diff, positions);
      const workspace = new Workspace(repo, join(directory, "diff.patch"), change.base);
      let first: Awaited<ReturnType<typeof citation>> | undefined;
      for (const file of files) {
        if (!positions.get(file.hunks[0]!)!.head.length) continue;
        const candidate = await citation(workspace, positions, file);
        if (scenario === "finding" && !candidate.readable) continue;
        first = candidate;
        break;
      }
      if (!first) continue;
      // Both engines get the same checklist, citing a line visible to that group.
      const locations = new Map([["global", first.location]]);
      for (const piece of chunk(units(files), swarmSettings({}).chunks)) {
        const entry = await citation(workspace, positions, piece.units[0]!);
        locations.set(piece.id, entry.location);
      }
      const readDiff = diffInPrompt(diff) ? null : first.diffLine;
      writeFileSync(join(directory, "diff.patch"), diff);
      writeFileSync(join(directory, "pr.json"), JSON.stringify({ title: change.title }));
      const input = {
        repo, directory, change, number: cases.length + 1, nwo: source ? "local/repo" : "laude-institute/rev-engine",
        file: first.file, line: first.line, finding: scenario === "finding", locations, readDiff,
      };
      const original = await replay(before, input, "legacy");
      const candidate = await replay(after, input, profile);
      if (JSON.stringify(original.callers) !== JSON.stringify(candidate.callers)) throw new Error("Reviewer responsibilities changed");
      cases.push({ head: change.head, pr: change.pr, original, candidate });
      if (cases.length === count) break;
    }
    if (!cases.length) throw new Error("No eligible changes in local history");
    return {
      upstream: UPSTREAM, ref, profile, scenario, requested: count, changes: cases.length,
      prs: cases.filter((change) => change.pr !== null).length,
      original: aggregate(cases.map((c) => c.original)), candidate: aggregate(cases.map((c) => c.candidate)), cases,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

interface Labels {
  expected: { id: string; severity: "high" | "medium" | "low" }[];
  original: (string | null)[];
  candidate: (string | null)[];
}

function score(labels: Labels, side: "original" | "candidate", count: number) {
  const matches = labels[side];
  const expected = new Map(labels.expected.map((item) => [item.id, item.severity]));
  const hits = new Set(matches.filter((id) => id !== null));
  if (matches.length !== count || expected.size !== labels.expected.length ||
      labels.expected.some(({ id, severity }) => !id || !["high", "medium", "low"].includes(severity)) ||
      hits.size !== matches.filter((id) => id !== null).length || [...hits].some((id) => !expected.has(id))) {
    throw new Error(`Invalid ${side} labels. Provide unique expected IDs and one unique match or null per finding.`);
  }
  const high = labels.expected.filter((item) => item.severity === "high");
  return {
    confirmed: hits.size, expected: expected.size, falsePositives: count - hits.size,
    recall: expected.size ? hits.size / expected.size : null,
    highRecall: high.length ? high.filter((item) => hits.has(item.id)).length / high.length : null,
  };
}

// Only the published findings have manual labels. Measure the votes on
// these findings separately from the total votes cast on all proposals.
function labeledVotes(trace: Trace | null, matches: (string | null)[]) {
  if (!trace?.final || trace.final.length !== matches.length) return null;
  let right = 0;
  let wrong = 0;
  const ballots = new Map(trace.verification.map((entry) => [entry.findingId, entry.ballots]));
  for (const [index, finding] of trace.final.entries()) {
    const votes = new Map((ballots.get(finding.findingId) ?? []).map((b) => [b.voter, b.verdict]));
    for (const verdict of votes.values()) {
      if (verdict !== "confirmed" && verdict !== "rejected") continue;
      if ((verdict === "confirmed") === (matches[index] !== null)) right++;
      else wrong++;
    }
  }
  return { right, wrong, agreement: right + wrong ? right / (right + wrong) : null };
}

interface Findings {
  pr: { repo: string; base: string; head: string };
  findings: unknown[];
  usage?: { prompt_tokens?: number; cached_tokens?: number; completion_tokens?: number; cost_usd?: number | null; time_in_ms?: number };
}

interface Run {
  meta: { repo: string; base: string; head: string; exit: number; seconds: number; model: string; attempts?: unknown[]; inference?: Summary };
}

type Summary = Partial<Record<"inputTokens" | "cachedTokens" | "uncachedTokens" | "cacheHitRate" | "outputTokens" | "actualUsd" | "estimatedUsd", number | null>> & {
  coverage?: { completed: number; planned: number } | null;
};

function read<T>(path: string): T | null {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

function live(directory: string, side: "original" | "candidate", labels?: Labels) {
  const out = existsSync(join(directory, "out")) ? join(directory, "out") : directory;
  const meta = read<Run>(join(directory, "run.json"))?.meta;
  const failed = meta && meta.exit !== 0;
  const findings = failed ? null : read<Findings>(join(out, "findings.json"));
  if (!findings && !failed) throw new Error(`Missing ${side} findings`);
  const trace = failed ? null : read<Trace>(join(out, "swarm.json"));
  const summary = meta?.inference ?? read<{ summary: Summary }>(join(out, "inference.json"))?.summary;
  // A legacy CLI result reports the final attempt alone. It cannot price a
  // failed attempt or disambiguate a missing cache counter from a genuine zero.
  const usage = (meta?.attempts?.length ?? 1) > 1 ? null : findings?.usage;
  const inputTokens = (summary ? summary.inputTokens : usage?.prompt_tokens || null) ?? null;
  const cachedTokens = (summary ? summary.cachedTokens : usage?.cached_tokens || null) ?? null;
  const outputTokens = (summary ? summary.outputTokens : usage?.completion_tokens || null) ?? null;
  const actualUsd = (summary ? summary.actualUsd : usage?.cost_usd) ?? null;
  const validCache = inputTokens !== null && cachedTokens !== null && cachedTokens >= 0 && cachedTokens <= inputTokens;
  // Older reports lack these fields. An explicit null on a newer report
  // means the measurement was unavailable across all attempts.
  const uncachedTokens = summary?.uncachedTokens !== undefined ? summary.uncachedTokens : validCache ? inputTokens - cachedTokens : null;
  const cacheHitRate = summary?.cacheHitRate !== undefined ? summary.cacheHitRate : validCache && inputTokens ? cachedTokens / inputTokens : null;
  const counts = summary?.coverage;
  const reviewCoverage = counts && Number.isSafeInteger(counts.completed) && Number.isSafeInteger(counts.planned)
    && counts.completed >= 0 && counts.completed <= counts.planned ? { completed: counts.completed, planned: counts.planned } : null;
  const quality = labels && findings ? score(labels, side, findings.findings.length) : null;
  const pr = findings?.pr ?? meta!;
  return {
    identity: { repo: pr.repo.replace(/^https:\/\/github.com\//, ""), head: pr.head, base: pr.base },
    settings: { model: trace?.settings?.model ?? meta?.model, verifier: trace?.settings?.verifier },
    metrics: {
      inputTokens, cachedTokens, outputTokens, uncachedTokens, cacheHitRate,
      actualUsd, estimatedUsd: summary?.estimatedUsd ?? null,
      usdPerConfirmed: quality?.confirmed && actualUsd != null ? actualUsd / quality.confirmed : null,
      durationMs: meta ? Math.round(meta.seconds * 1000) : findings?.usage?.time_in_ms ?? null,
      failed: failed ?? null, findings: findings?.findings.length ?? null,
      coverage: trace ? coverage(trace) : null, reviewCoverage, quality,
      labeledVotes: labels && findings ? labeledVotes(trace, labels[side]) : null,
    },
  };
}

export function compare(original: string, candidate: string, labels?: Labels) {
  const a = live(original, "original", labels);
  const b = live(candidate, "candidate", labels);
  if (!a.identity.head || !a.identity.base || JSON.stringify(a.identity) !== JSON.stringify(b.identity)) {
    throw new Error("Both runs must cover the same repository, base and head");
  }
  for (const key of ["model", "verifier"] as const) {
    if (a.settings[key] && b.settings[key] && a.settings[key] !== b.settings[key]) throw new Error(`Different ${key} across runs`);
  }
  return { original: a.metrics, candidate: b.metrics };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      count: { type: "string", default: "30" }, profile: { type: "string", default: "economy" },
      scenario: { type: "string", default: "clean" }, "prs-only": { type: "boolean", default: false },
      repo: { type: "string" }, ref: { type: "string" },
      compare: { type: "boolean" }, labels: { type: "string" },
    },
  });
  if (values.compare) {
    if (positionals.length !== 2) throw new Error("Use --compare ORIGINAL CANDIDATE [--labels FILE]");
    const labels = values.labels ? JSON.parse(readFileSync(values.labels, "utf8")) as Labels : undefined;
    return compare(positionals[0]!, positionals[1]!, labels);
  }
  if (values.labels || positionals.length) throw new Error("Unexpected arguments. See docs/efficiency.md");
  return benchmark(values.repo, values.ref, Number(values.count), values["prs-only"], values.profile, values.scenario);
}

if (import.meta.main) console.log(JSON.stringify(await main(), null, 2));
