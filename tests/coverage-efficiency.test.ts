import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hedge, swarmReview, swarmSettings } from "../experiments/prototypes/swarm/review.ts";
import { CHUNK_TASKS, DEFAULT_TASK_NAMES, GLOBAL_TASKS } from "../experiments/prototypes/swarm/tasks.ts";
import { loadConfig } from "../src/config.ts";
import { createChat, emptyUsage, ModelError, type Chat, type ChatMessage, type ChatRequest } from "../src/llm.ts";

function fixture(t: TestContext, overrides: Record<string, string> = {}) {
  const parent = mkdtempSync(join(tmpdir(), "coverage-"));
  const repo = join(parent, "repo");
  mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  writeFileSync(join(repo, "pool.ts"), "export const limit = 100;\n");
  execFileSync("git", ["-C", repo, "add", "pool.ts"]);
  const diff = join(parent, "diff.patch");
  writeFileSync(diff, "diff --git a/pool.ts b/pool.ts\n--- a/pool.ts\n+++ b/pool.ts\n@@ -1 +1 @@\n-export const limit = 10;\n+export const limit = 100;\n");
  const env = {
    RB_CONFIG_PROFILE: "economy", RB_CONFIG_SWARM: "on", RB_CONFIG_SWARM_TASKS: "promise",
    RB_CONFIG_SWARM_TARGET: "60", RB_CONFIG_SWARM_LIMIT: "", RB_CONFIG_SWARM_COPIES: "1",
    RB_CONFIG_SWARM_SPLIT: "task", RB_CONFIG_SWARM_VOTES: "3", RB_CONFIG_SWARM_CONTEXT: "rich",
    RB_CONFIG_SWARM_HEDGE: "", RB_CONFIG_SWARM_CONCURRENCY: "", ...overrides,
  };
  const saved = Object.keys(env).map((name) => [name, process.env[name]] as const);
  t.after(() => {
    rmSync(parent, { recursive: true, force: true });
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, env);
  const config = loadConfig({
    ...env, RB_NWO: "example/repo", RB_PR_NUMBER: "1", RB_BASE: "a".repeat(40), RB_HEAD: "b".repeat(40),
    RB_REPO: repo, RB_DIFF: diff, RB_PR_JSON: join(parent, "missing"), RB_PRIOR_JSON: join(parent, "none"),
    RB_OUT: join(parent, "findings.json"), RB_MODEL_BASE_URL: "https://model.example.test", MODEL_API_KEY: "offline",
  });
  return {
    config,
    run: (chat: Chat) => swarmReview(config, chat, () => {}),
    trace: () => JSON.parse(readFileSync(join(parent, "swarm.json"), "utf8")),
  };
}

function answer(request: ChatRequest, value: unknown): ChatMessage {
  const name = request.tools.at(-1)!.function.name;
  const args = typeof value === "string" ? value : JSON.stringify(value);
  return { role: "assistant", tool_calls: [{ type: "function", id: "reply", function: { name, arguments: args } }] };
}

const checked = [
  "pool.ts:1 the title makes no claim about limit",
  "pool.ts:1 the exported constant changes directly",
  "pool.ts:1 there are no option parsers",
  "diff:6 no dependencies accompany the increased limit",
];
const finding = {
  file: "pool.ts", start_line: 1, end_line: 1, severity: "high", kind: "defect",
  confidence: 0.9, title: "Limit increased", detail: "A hundred exceeds the connection budget.",
};
const clean = { checked, findings: [] };
const report = { checked, findings: [finding] };
const ballot = { verdicts: [{ id: "f1", verdict: "confirmed", reason: "The pool budget is ten.", duplicate_of: null }] };

function read(name: string, args: object): ChatMessage {
  return { role: "assistant", tool_calls: [{ type: "function", id: "read", function: { name, arguments: JSON.stringify(args) } }] };
}

function cite(request: ChatRequest, location: string) {
  const task = [...CHUNK_TASKS, ...GLOBAL_TASKS].find(({ name }) => request.caller!.split("/")[1]!.split("#")[0] === name)!;
  return answer(request, { findings: [], checked: task.steps.map((step, i) => `${location} inspected ${step.slice(0, 32)} (${i})`) });
}

test("an unseen line needs a successful head read or matching search result before repair", async (t) => {
  const { run, config, trace } = fixture(t);
  const path = "caller.ts";
  writeFileSync(join(config.repoDir, path), "const first = 1;\nconst second = 2;\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", config.repoDir, ...args], { encoding: "utf8" });
  git("add", path);
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "base");
  config.base = git("rev-parse", "HEAD").trim();
  for (const tool of [
    read("read_file", { path, start_line: 2, line_count: 1 }),
    read("search", { path, query: "second", ignore_case: false }),
  ]) {
    let turn = 0;
    await run(async (request) => {
      switch (++turn) {
        case 1: return read("list_files", { path: "" });
        case 2: return read("read_base_file", { path, start_line: 2, line_count: 1 });
        case 3: return read("read_file", { path, start_line: 1, line_count: 1 });
        case 5:
          assert.match(request.messages.at(-1)!.content!, /Read missing evidence/);
          return tool;
        default: return cite(request, "caller.ts:2");
      }
    });
    assert.equal(turn, 6);
    assert.equal(trace().agents[0].attempts, 1);
  }
});

test("a copy or fresh attempt cannot borrow another conversation's read", async (t) => {
  const { run, config } = fixture(t, { RB_CONFIG_SWARM_COPIES: "2", RB_CONFIG_SWARM_CONCURRENCY: "1" });
  writeFileSync(join(config.repoDir, "other.ts"), "export const other = 1;\n");
  await assert.rejects(run(async (request) => {
    if (request.messages.length === 2 && !request.caller!.endsWith("#2")) {
      return read("read_file", { path: "other.ts", start_line: 1, line_count: 1 });
    }
    if (request.caller === "global/promise/2") throw new ModelError(408, "timeout");
    return cite(request, "other.ts:1");
  }), { coverage: { completed: 1, planned: 2 } });
});

test("an omitted global diff requires a read of the exact raw line, excluding removed lines from head", async (t) => {
  const { run, config } = fixture(t);
  const padding = "// " + "x".repeat(80_000) + "\n";
  writeFileSync(config.diffPath, readFileSync(config.diffPath, "utf8").replace("+1 @@", "+1,2 @@") + "+" + padding);
  writeFileSync(join(config.repoDir, "pool.ts"), "export const limit = 100;\n" + padding);
  let turn = 0;
  await run(async (request) => {
    switch (++turn) {
      case 1: return cite(request, "diff:5");
      case 2: return read("read_diff", { start_line: 5, line_count: 1 });
      case 3: return cite(request, "pool.ts:1");
      case 4: return read("read_diff", { start_line: 6, line_count: 1 });
      default: return answer(request, { ...clean, checked: [...checked.slice(0, 3), "diff:5 old limit is removed"] });
    }
  });
  assert.equal(turn, 5);
});

test("two chunks with identical hunks cite their own raw positions, including lines outside source windows", async (t) => {
  const { run, config } = fixture(t, { RB_CONFIG_SWARM_TASKS: "logic", RB_CONFIG_SWARM_CONTEXT: "basic" });
  const body = Array.from({ length: 301 }, (_, i) => `row ${i + 1}`);
  const diff = ["left", "right"].map((path) => {
    writeFileSync(join(config.repoDir, path), body.join("\n"));
    return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1,301 @@", "-old", ...body.map((row) => "+" + row)].join("\n");
  }).join("\n");
  writeFileSync(config.diffPath, diff);
  let calls = 0;
  await run(async (request) => {
    calls++;
    const left = request.caller === "c1/logic";
    if (request.messages.length === 2) return cite(request, left ? "diff:311" : "left:301");
    assert.match(request.messages.at(-1)!.content!, /Read missing evidence/);
    return cite(request, left ? "left:301" : "diff:311");
  });
  assert.equal(calls, 4);
});

test("a chunk can cite caller windows but cannot use an ordinary file line beyond the supplied context", async (t) => {
  const { run, config } = fixture(t, { RB_CONFIG_SWARM_TASKS: "logic" });
  const path = "caller.ts";
  writeFileSync(join(config.repoDir, path), "import { limit } from './pool';\nexport const active = true;\n" + "// padding\n".repeat(100));
  execFileSync("git", ["-C", config.repoDir, "add", path]);
  let turns = 0;
  await run(async (request) => cite(request, ++turns === 1 ? "caller.ts:102" : "caller.ts:2"));
  assert.equal(turns, 2);
});

test("checked coverage and hedge controls are opt-in", () => {
  assert.equal(swarmSettings({}).profile, null);
  assert.equal(swarmSettings({}).hedge, true);
  assert.equal(swarmSettings({ RB_CONFIG_PROFILE: "economy" }).hedge, false);
  assert.equal(swarmSettings({ RB_CONFIG_PROFILE: "balanced", RB_CONFIG_SWARM_HEDGE: "off" }).hedge, false);
  assert.throws(() => swarmSettings({ RB_CONFIG_PROFILE: "fast" }), /PROFILE/);
  assert.throws(() => swarmSettings({ RB_CONFIG_SWARM_HEDGE: "yes" }), /HEDGE/);
  assert.throws(() => swarmSettings({ RB_CONFIG_SWARM_CONCURRENCY: "0" }), /CONCURRENCY/);
});

test("economy keeps every clean reviewer and copy with a five-job limit and real shared prefix groups", async (t) => {
  const { run, trace } = fixture(t, { RB_CONFIG_SWARM_TASKS: "", RB_CONFIG_SWARM_COPIES: "2", RB_CONFIG_SWARM_CONCURRENCY: "5" });
  const hashes = new Map<string, Set<string>>();
  let running = 0;
  let peak = 0;
  let calls = 0;
  const result = await run(async (request) => {
    calls++;
    peak = Math.max(peak, ++running);
    await delay(2);
    running--;
    assert.ok(request.timeoutMs > 60_000, "the queue can use the run budget beyond the fast target");
    assert.equal(request.hedged, undefined);
    assert.match(request.cacheGroup!, /^[a-f0-9]{64}$/);
    const [scope, task] = request.caller!.split("/");
    if (!hashes.has(scope!)) hashes.set(scope!, new Set());
    hashes.get(scope!)!.add(request.cacheGroup!);
    const reviewer = [...CHUNK_TASKS, ...GLOBAL_TASKS].find((item) => item.name === task)!;
    const steps = reviewer.steps.map((step, i) => `pool.ts:1 reviewed ${step.slice(0, 32)} (${i})`);
    return answer(request, { findings: [], checked: steps });
  });
  const planned = DEFAULT_TASK_NAMES.length * 2;
  assert.equal(calls, planned);
  assert.equal(peak, 5);
  assert.deepEqual(result.coverage, { completed: planned, planned });
  assert.deepEqual(trace().coverage, result.coverage);
  assert.deepEqual([...hashes.values()].map((group) => group.size), [1, 1]);
  assert.equal(new Set([...hashes.values()].flatMap((set) => [...set])).size, 2);
  assert.equal(trace().agents.length, planned);
  for (const agent of trace().agents) {
    assert.equal(agent.status, "empty");
    assert.equal(agent.completion, "completed_clean");
    assert.equal(agent.attempts, 1);
  }
});

for (const profile of ["balanced", "maximum-quality"]) {
  test(`${profile} keeps all second looks, requires evidence even on fast turns and never reruns a completed clean job`, async (t) => {
    const { run, trace } = fixture(t, { RB_CONFIG_PROFILE: profile });
    let calls = 0;
    await run(async (request) => {
      calls++;
      assert.ok((request.tools.at(-1)!.function.parameters.required as string[]).includes("checked"));
      const prompt = request.messages[1]!.content!;
      assert.match(prompt, /exactly 4 checked entries/);
      assert.doesNotMatch(prompt, /Answer first|Do not read files before/);
      assert.match(prompt, /Batch any necessary reads now/);
      if (calls > 1) assert.match(request.messages.at(-1)!.content!, /full checked list/);
      return answer(request, clean);
    });
    assert.equal(calls, 4);
    assert.equal(trace().agents[0].completion, "completed_clean");
    assert.equal(trace().agents[0].attempts, 1);
  });
}

test("an unavailable optional second look preserves checked coverage and required votes", async (t) => {
  const { run, trace } = fixture(t, { RB_CONFIG_PROFILE: "balanced" });
  for (const status of [408, 429, 500]) {
    const result = await run(async (request) => {
      if (request.caller!.startsWith("verifier")) return answer(request, ballot);
      if (request.messages.length === 2) return answer(request, status === 500 ? report : clean);
      throw new ModelError(status, "unavailable");
    });
    const agent = trace().agents[0];
    assert.equal(agent.attempts, 1);
    assert.deepEqual(agent.checked, checked);
    assert.equal(agent.completion, status === 500 ? "completed_with_findings" : "completed_clean");
    const planned = status === 500 ? 4 : 1;
    assert.deepEqual(result.coverage, { completed: planned, planned });
    if (status === 500) assert.deepEqual(result.checks, [{ confirmed: 3, cast: 3 }]);
  }
});

test("a provider failure after new investigation or an incomplete second look cannot restore earlier coverage", async (t) => {
  const { run, trace } = fixture(t, { RB_CONFIG_PROFILE: "balanced" });
  for (const reply of [
    () => read("read_file", { path: "pool.ts", start_line: 1, line_count: 1 }),
    (request: ChatRequest) => answer(request, '{"findings":'),
    (request: ChatRequest) => answer(request, `{"findings":[${JSON.stringify(finding)},{"file":`),
    (request: ChatRequest) => ({ ...answer(request, clean), truncated: true }),
    (request: ChatRequest) => answer(request, { ...clean, findings: [null] }),
    (request: ChatRequest) => answer(request, { ...clean, checked: checked.slice(1) }),
    (request: ChatRequest) => answer(request, { ...clean, unresolved: ["Need the caller"] }),
  ]) {
    let calls = 0;
    await assert.rejects(run(async (request) => {
      if (++calls === 1) return answer(request, clean);
      if (calls === 2) return reply(request);
      throw new ModelError(500, "unavailable");
    }), { coverage: { completed: 0, planned: 1 } });
    assert.equal(calls, 3);
    assert.equal(trace().agents[0].completion, "failed");
  }
});

test("checked reviews accept visible ranges and lists only after every line is shown", async (t) => {
  const { run, trace } = fixture(t);
  let rounds = 0;
  await run(async (request) => {
    const entries = ["diff:5-6 the exported limit increased", "diff:5,6 both versions export a number", ...checked.slice(2)];
    if (++rounds === 1) {
      return answer(request, { checked: ["diff:5-7 hidden end line", "diff:5,7 hidden list item",
        "diff:1-9999999999999999999999 excessive range", "diff:6-5 reversed range"], findings: [], unresolved: ["Need evidence"] });
    }
    const feedback = request.messages.at(-1)!.content!;
    assert.match(feedback, /open questions/);
    assert.match(feedback, /Step 1: line 7 not shown/);
    assert.match(feedback, /Step 2: line 7 not shown/);
    assert.match(feedback, /Step 3: cite a single/);
    assert.match(feedback, /Step 4: cite a single/);
    return answer(request, { checked: entries, findings: [], unresolved: [] });
  });
  assert.equal(rounds, 2);
  assert.equal(trace().agents[0].attempts, 1);
});

test("repairs identify checklist problems without echoing untrusted entries", async (t) => {
  const { run } = fixture(t);
  let rounds = 0;
  await run(async (request) => {
    if (++rounds === 1) return answer(request, { findings: [], checked: [checked[0], checked[0], "untrusted text"] });
    const feedback = request.messages.at(-1)!.content!;
    assert.match(feedback, /Received 3 entries/);
    assert.match(feedback, /Step 2: give a distinct observation/);
    assert.match(feedback, /Step 3: start with/);
    assert.doesNotMatch(feedback, /untrusted text/);
    return answer(request, clean);
  });
  assert.equal(rounds, 2);
});

test("open questions preserve prior findings and trigger a read in the original conversation before three independent votes", async (t) => {
  const { run, trace } = fixture(t);
  let rounds = 0;
  const votes = new Set<string>();
  const outcome = await run(async (request) => {
    if (request.caller!.startsWith("verifier")) {
      votes.add(request.caller!);
      return answer(request, ballot);
    }
    if (++rounds === 1) return answer(request, { ...report, unresolved: ["Where is the limit used?"] });
    if (rounds === 2) {
      assert.match(request.messages.at(-1)!.content!, /open questions/);
      return { role: "assistant", tool_calls: [{ id: "r", type: "function", function: { name: "read_file", arguments: '{"path":"pool.ts","start_line":1,"line_count":1}' } }] };
    }
    assert.equal(request.messages.at(-1)!.role, "tool");
    return answer(request, { ...clean, unresolved: [] });
  });
  assert.equal(rounds, 3);
  assert.equal(votes.size, 3);
  assert.equal(outcome.findings.length, 1);
  assert.equal(outcome.confirmedFindings, 1);
  assert.deepEqual(outcome.coverage, { completed: 4, planned: 4 });
  assert.equal(trace().agents[0].completion, "completed_with_findings");
});

test("only a timed-out job is retried and only an invalid ballot needs a second voter attempt", async (t) => {
  const { run, trace } = fixture(t, { RB_CONFIG_SWARM_COPIES: "2" });
  const calls: string[] = [];
  const outcome = await run(async (request) => {
    const caller = request.caller!;
    calls.push(caller);
    if (caller === "global/promise") throw new ModelError(408, "timed out");
    if (caller === "global/promise#2") return answer(request, report);
    if (caller === "global/promise/2") return answer(request, clean);
    return answer(request, caller === "verifier/b1v2" ? { verdicts: [] } : ballot);
  });
  assert.deepEqual(calls.sort(), ["global/promise", "global/promise#2", "global/promise/2",
    "verifier/b1v1", "verifier/b1v2", "verifier/b1v2#2", "verifier/b1v3"]);
  assert.deepEqual(outcome.coverage, { completed: 5, planned: 5 });
  assert.deepEqual(outcome.checks, [{ confirmed: 3, cast: 3 }]);
  assert.equal(trace().agents.length, 2);
});

test("a corrected checklist retains sound proposals from a cut-off submission", async (t) => {
  const { run, trace } = fixture(t);
  let calls = 0;
  const outcome = await run(async (request) => {
    if (request.caller!.startsWith("verifier")) return answer(request, ballot);
    if (++calls === 1) return answer(request, `{"findings":[${JSON.stringify(finding)},{"file":`);
    assert.match(request.messages.at(-1)!.content!, /cut off/);
    return answer(request, clean);
  });
  assert.equal(calls, 2);
  assert.equal(outcome.findings.length, 1);
  assert.equal(trace().agents[0].completion, "completed_with_findings");
});

for (const kind of ["parallel", "checked first"]) {
  test(`a clean correction preserves complete findings from an ambiguous submission (${kind})`, async (t) => {
    const { run, trace } = fixture(t);
    let calls = 0;
    const outcome = await run(async (request) => {
      if (request.caller!.startsWith("verifier")) return answer(request, ballot);
      if (++calls > 1) return answer(request, clean);
      if (kind === "checked first") {
        return answer(request, `{"checked":${JSON.stringify(checked)},"findings":[${JSON.stringify(finding)},{"file":`);
      }
      const first = answer(request, clean);
      first.tool_calls!.push({ ...answer(request, report).tool_calls![0]!, id: "second" });
      return first;
    });
    assert.equal(calls, 2);
    assert.equal(outcome.findings.length, 1);
    assert.equal(trace().agents[0].completion, "completed_with_findings");
  });
}

test("unsuccessful provider finishes cannot pass checked coverage with a valid-looking empty answer", async (t) => {
  const { run } = fixture(t, { RB_CONFIG_SWARM_CONCURRENCY: "1" });
  for (const finish_reason of ["error", "content_filter"]) {
    const chat = createChat({
      baseUrl: "https://filtered.test", apiKey: "offline", usage: emptyUsage(), effort: null, optimized: true,
      fetchImpl: async (_, init) => Response.json({
        choices: [{ finish_reason, message: answer(JSON.parse(String(init?.body)), clean) }],
      }),
    });
    await assert.rejects(run(chat), { message: /incomplete coverage/, coverage: { completed: 0, planned: 1 } });
  }
});

test("a stalled primary leaves time for an eligible fallback within a checked job's deadline", async (t) => {
  const { config, run } = fixture(t, { RB_CONFIG_SWARM_CONCURRENCY: "1" });
  config.budgetMs = 3_000;
  const attempts: string[] = [];
  const chat = createChat({
    baseUrl: "https://slow.test", apiKey: "offline", usage: emptyUsage(), effort: null, optimized: true,
    fallbacks: [{ baseUrl: "https://available.test", apiKey: "offline", model: config.models[0]! }],
    fetchImpl: async (url, init) => {
      const host = new URL(String(url)).hostname;
      attempts.push(host);
      if (host === "slow.test") await delay(5_000, undefined, { signal: init!.signal! });
      return Response.json({ choices: [{ message: answer(JSON.parse(String(init?.body)), clean) }] });
    },
  });
  const result = await run(chat);
  assert.deepEqual(attempts, ["slow.test", "available.test"]);
  assert.deepEqual(result.coverage, { completed: 1, planned: 1 });
});

test("a grouped chunk needs evidence for every task, including on the normal pace", async (t) => {
  const { run, trace } = fixture(t, { RB_CONFIG_SWARM_TARGET: "0", RB_CONFIG_SWARM_TASKS: "callers,logic", RB_CONFIG_SWARM_SPLIT: "chunk" });
  const tasks = CHUNK_TASKS.filter((task) => ["callers", "logic"].includes(task.name));
  const observations = tasks.flatMap((task) => task.steps.map((step, i) => `pool.ts:1 inspected ${step.slice(0, 36)} (${i})`));
  let calls = 0;
  const outcome = await run(async (request) => {
    assert.equal(request.caller, "c1/all");
    return answer(request, { checked: ++calls === 1 ? observations.slice(1) : observations, findings: [] });
  });
  assert.equal(calls, 2);
  assert.deepEqual(outcome.coverage, { completed: 1, planned: 1 });
  assert.equal(trace().agents[0].checked.length, observations.length);
});

test("uncertain votes complete the ballot without counting as confirmations", async (t) => {
  const { run } = fixture(t);
  const outcome = await run(async (request) => answer(request, request.caller!.startsWith("global")
    ? report : { verdicts: [{ ...ballot.verdicts[0], verdict: "uncertain" }] }));
  assert.equal(outcome.confirmedFindings, 0);
  assert.deepEqual(outcome.coverage, { completed: 4, planned: 4 });
  assert.deepEqual(outcome.checks, [{ confirmed: 0, cast: 3 }]);
});

test("missing or fabricated evidence, malformed findings and truncation cannot pass even on repeat", async (t) => {
  const { config, run, trace } = fixture(t);
  writeFileSync(join(config.repoDir, "unseen.ts"), "export const invisible = true;\n");
  config.attempt = 2;
  const cases: [unknown, string, boolean?][] = [
    [{ findings: [] }, "incomplete"],
    [{ ...clean, checked: checked.slice(1) }, "incomplete"],
    [{ ...clean, checked: checked.map(() => checked[0]) }, "incomplete"],
    [{ ...clean, checked: ["unseen.ts:1 an existing file outside the diff", ...checked.slice(1)] }, "incomplete"],
    [{ ...clean, checked: ["pool.ts:2 a fictional check", ...checked.slice(1)] }, "incomplete"],
    [{ ...clean, checked: ["diff:7 impossible diff line", ...checked.slice(1)] }, "incomplete"],
    [{ ...clean, unresolved: ["Still need callers"] }, "incomplete"],
    [{ ...clean, unresolved: false }, "invalid_submission"],
    [{ checked }, "invalid_submission"],
    [{ checked, findings: [null] }, "invalid_submission"],
    [{ checked, findings: [{ ...finding, file: "missing.ts" }] }, "invalid_submission"],
    [{ checked, findings: [{ ...finding, end_line: 99 }] }, "invalid_submission"],
    [{ checked, findings: [finding, { ...finding, title: "" }] }, "invalid_submission"],
    ['{"findings":', "invalid_submission"],
    [clean, "truncated", true],
  ];
  for (const [value, completion, truncated] of cases) {
    let calls = 0;
    await assert.rejects(run(async (request) => {
      calls++;
      return { ...answer(request, value), truncated: Boolean(truncated) };
    }), { message: /incomplete coverage/, coverage: { completed: 0, planned: 1 } });
    const agent = trace().agents[0];
    assert.equal(agent.completion, completion);
    assert.equal(agent.status, "failed");
    assert.ok(calls > 1 && calls <= 6);
  }
});

test("empty follow-ups cannot erase an invalid proposed finding in either conversation", async (t) => {
  const { run, trace } = fixture(t);
  await assert.rejects(run(async (request) => answer(request, request.messages.length === 2
    ? { checked, findings: [{ ...finding, file: "missing.ts" }] } : clean)), /incomplete coverage/);
  assert.equal(trace().agents[0].attempts, 2);
  assert.equal(trace().agents[0].completion, "invalid_submission");
});

test("correcting a malformed duplicate completes the same review and verifies one proposal", async (t) => {
  const { run, trace } = fixture(t);
  const calls: string[] = [];
  const result = await run(async (request) => {
    calls.push(request.caller!);
    if (request.caller!.startsWith("verifier")) return answer(request, ballot);
    if (request.messages.length === 2) return answer(request, { checked, findings: [finding, { ...finding, end_line: 99 }] });
    assert.match(request.messages.at(-1)!.content!, /Correct malformed findings/);
    return answer(request, report);
  });
  assert.deepEqual(calls.sort(), ["global/promise", "global/promise", "verifier/b1v1", "verifier/b1v2", "verifier/b1v3"]);
  const agent = trace().agents[0];
  assert.equal(agent.attempts, 1);
  assert.equal(agent.submitted, 3);
  assert.equal(agent.kept, 1);
  assert.equal(agent.completion, "completed_with_findings");
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.checks, [{ confirmed: 3, cast: 3 }]);
  assert.deepEqual(result.coverage, { completed: 4, planned: 4 });
});

test("a parallel submission in the same turn cannot repair a malformed proposal", async (t) => {
  const { run, trace } = fixture(t);
  await assert.rejects(run(async (request) => {
    if (request.caller!.startsWith("verifier")) return answer(request, ballot);
    if (request.messages.length > 2) return answer(request, clean);
    const reply = answer(request, { checked, findings: [{ ...finding, end_line: 99 }] });
    reply.tool_calls!.push({ ...answer(request, report).tool_calls![0]!, id: "second" });
    return reply;
  }), { coverage: { completed: 0, planned: 1 } });
  assert.equal(trace().agents[0].completion, "invalid_submission");
});

test("a fresh conversation can independently support a clean review after malformed findings", async (t) => {
  const { run, trace } = fixture(t);
  const result = await run(async (request) => {
    if (request.caller!.endsWith("#2")) return answer(request, clean);
    return answer(request, request.messages.length === 2 ? { checked, findings: [null] } : clean);
  });
  assert.deepEqual(result.coverage, { completed: 1, planned: 1 });
  const agent = trace().agents[0];
  assert.equal(agent.attempts, 2);
  assert.equal(agent.completion, "completed_clean");
  assert.equal(agent.submitted, 1);
});

test("a fresh conversation preserves usable candidates, deduplication and submission counts", async (t) => {
  const { run, trace } = fixture(t);
  for (const retry of [clean, report]) {
    const result = await run(async (request) => {
      if (request.caller!.startsWith("verifier")) return answer(request, ballot);
      if (request.caller!.endsWith("#2")) return answer(request, retry);
      return answer(request, request.messages.length === 2 ? { checked, findings: [finding, null] } : clean);
    });
    const agent = trace().agents[0];
    assert.equal(agent.attempts, 2);
    assert.equal(agent.completion, "completed_with_findings");
    assert.equal(agent.submitted, 2 + retry.findings.length);
    assert.equal(agent.kept, 1);
    assert.deepEqual(result.checks, [{ confirmed: 3, cast: 3 }]);
  }
});

test("a fresh conversation that never submits has no checklist from the earlier attempt", async (t) => {
  const { run, trace } = fixture(t);
  await assert.rejects(run(async (request) => {
    if (request.caller!.endsWith("#2")) throw new ModelError(500, "unavailable");
    return answer(request, { checked, findings: [null] });
  }), { coverage: { completed: 0, planned: 1 } });
  assert.deepEqual(trace().agents[0].checked, []);
});

test("a failed reviewer leaves other jobs complete and configuration errors are never retried", async (t) => {
  const { run, trace } = fixture(t, { RB_CONFIG_SWARM_COPIES: "2" });
  let calls = 0;
  await assert.rejects(run(async (request) => {
    calls++;
    if (request.caller === "global/promise") throw new ModelError(401, "authentication failed");
    return answer(request, clean);
  }), { coverage: { completed: 1, planned: 2 } });
  assert.equal(calls, 2);
  assert.deepEqual(trace().agents.map((job: { completion: string }) => job.completion).sort(), ["completed_clean", "failed"]);
});

test("a missing voter or a malformed ballot blocks a strict review even on repeat", async (t) => {
  const { config, run, trace } = fixture(t);
  config.verify = "strict";
  config.attempt = 2;
  for (const malformed of [null, [], [{ ...ballot.verdicts[0], id: "unknown" }], [...ballot.verdicts, ...ballot.verdicts]]) {
    await assert.rejects(run(async (request) => {
      if (request.caller!.startsWith("global")) return answer(request, report);
      if (!request.caller!.startsWith("verifier/b1v1")) return answer(request, ballot);
      if (!malformed) throw new ModelError(503, "unavailable");
      return answer(request, { verdicts: malformed });
    }), { message: /incomplete verification/, coverage: { completed: 3, planned: 4 } });
    assert.equal(trace().verification[0].ballots[0].verdict, null);
  }
});

test("a queued voter that can no longer finish leaves a visible coverage deficit", async (t) => {
  const { run, trace } = fixture(t, { RB_CONFIG_SWARM_CONCURRENCY: "1", RB_CONFIG_SWARM_LIMIT: "60" });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await assert.rejects(run(async (request) => {
    if (request.caller!.startsWith("global")) return answer(request, report);
    now += 60_000;
    return answer(request, ballot);
  }), { message: /incomplete verification/, coverage: { completed: 1, planned: 4 } });
  assert.equal(trace().verification[0].ballots.length, 3);
});

test("an enabled swarm hedge cancels the slow original and keeps the winning answer", async (t) => {
  const { run, trace } = fixture(t, { RB_CONFIG_SWARM_HEDGE: "on" });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cancelled = false;
  const outcome = await run(async (request) => {
    if (request.hedged) return answer(request, clean);
    return new Promise((_, reject) => {
      request.signal!.addEventListener("abort", () => { cancelled = true; reject(request.signal!.reason); });
      setImmediate(() => t.mock.timers.tick(25_000));
    });
  });
  assert.ok(cancelled);
  assert.equal(trace().hedged, 1);
  assert.deepEqual(outcome.coverage, { completed: 1, planned: 1 });
});

test("when the original wins the backup is aborted and the caller's signal stays intact", async () => {
  const parent = new AbortController();
  const sent = { count: 0 };
  let first: (message: ChatMessage) => void;
  let cancelled = false;
  const chat: Chat = async (request) => {
    if (!request.hedged) return new Promise((resolve) => { first = resolve; });
    first({ role: "assistant", content: "original" });
    return new Promise((_, reject) => request.signal!.addEventListener("abort", () => {
      cancelled = true;
      reject(request.signal!.reason);
    }));
  };
  const reply = await hedge(chat, 5, sent)({ model: "m", messages: [], tools: [], timeoutMs: 5_000, signal: parent.signal });
  assert.ok(cancelled);
  assert.ok(!parent.signal.aborted);
  assert.equal(reply.content, "original");
  assert.equal(sent.count, 1);
});
