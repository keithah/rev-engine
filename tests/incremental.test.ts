import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { swarmReview } from "../experiments/prototypes/swarm/review.ts";
import { CHUNK_TASKS, GLOBAL_TASKS } from "../experiments/prototypes/swarm/tasks.ts";
import { submitCheckedReview } from "../experiments/prototypes/swarm/prompts.ts";
import { loadConfig } from "../src/config.ts";
import { ModelError, type Chat, type ChatRequest } from "../src/llm.ts";

const alpha = "packages/alpha/source.js";
const beta = "packages/beta/limits.js";
const alphaTest = "packages/alpha/test.js";
const source = (n: number) => `export const thresholds = [
${Array.from({ length: 125 }, (_, i) => "  " + (i + n) + ",").join("\n")}
];
export function strictLimit(index) {
  return thresholds[index] ?? 0;
}
`;
const limits = (n: number) => `export function connectionLimit(cores) {
  return Math.max(1, cores * ${n});
}
`;
const issue = {
  file: alpha, start_line: 2, end_line: 2, severity: "high", kind: "defect", confidence: 0.9,
  title: "First limit too low", detail: "The first pool needs more connections than the threshold permits.",
};
const prior = { entries: [{ id: "P1", decision: "deferred", title: issue.title, file: alpha, reason: "prior-private-note" }] };

function fixture(t: TestContext, dependency = "") {
  const root = mkdtempSync(join(tmpdir(), "incremental-"));
  const repo = join(root, "repo");
  const dir = join(root, "state");
  const state = join(dir, "review-v1.json");
  const env = {
    RB_CONFIG_PROFILE: "economy", RB_CONFIG_INCREMENTAL: "on", RB_CONFIG_FULL_REVIEW: "off", RB_STATE_DIR: dir,
    RB_CONFIG_SWARM: "on", RB_CONFIG_SWARM_TASKS: "logic,together", RB_CONFIG_SWARM_COPIES: "1",
    RB_CONFIG_SWARM_VOTES: "3", RB_CONFIG_SWARM_CONTEXT: "rich", RB_CONFIG_SWARM_SPLIT: "task",
    RB_CONFIG_SWARM_TARGET: "60", RB_CONFIG_SWARM_HEDGE: "off", RB_CONFIG_SWARM_CHUNKS: "10",
  };
  const saved = Object.keys(env).map((name) => [name, process.env[name]] as const);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, env);
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  git("init", "-q");
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), data);
  };
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "snapshot");
    return git("rev-parse", "HEAD").trim();
  };
  write("AGENTS.md", "Review source against base rules.\n");
  write("package.json", JSON.stringify({ private: true, workspaces: ["packages/*"] }));
  write(".gitignore", "ignored.js\n");
  write("README.md", "Pool sizing libraries\n");
  for (const name of ["alpha", "beta"]) write("packages/" + name + "/package.json", JSON.stringify({ name, type: "module" }));
  write(alpha, "export const thresholds = [];\n");
  write(alphaTest, 'import { strictLimit } from "./source.js";\nimport assert from "node:assert/strict";\nassert.ok(strictLimit(0) > 0);\n');
  write(beta, limits(2));
  if (dependency) write("packages/alpha/extra.js", dependency);
  const base = commit();
  write(alpha, source(1));
  write(beta, limits(5));
  const head = commit();
  const inputs = {
    ...env, RB_NWO: "example/repo", RB_PR_NUMBER: "3", RB_BASE: base, RB_HEAD: head, RB_REPO: repo,
    RB_OUT: join(root, "findings.json"), RB_DIFF: join(root, "diff.patch"),
    RB_PR_JSON: join(root, "pr.json"), RB_PRIOR_JSON: join(root, "prior.json"),
    RB_MODEL_BASE_URL: "https://model.example.test", MODEL_API_KEY: "test-secret",
  };
  const config = loadConfig(inputs);
  const patch = () => writeFileSync(config.diffPath, git("diff", config.base, config.head));
  patch();
  const update = (file: string, text: string) => {
    write(file, text);
    config.head = commit();
    patch();
  };
  const calls: ChatRequest[] = [];
  const review = async (reply?: Chat) => {
    calls.length = 0;
    const result = await swarmReview(config, async (request) => {
      calls.push(request);
      return reply ? reply(request) : answer(request);
    }, () => {});
    const trace = JSON.parse(readFileSync(join(root, "swarm.json"), "utf8"));
    return { result, trace, callers: calls.map(({ caller }) => caller!).sort() };
  };
  return { config, inputs, repo, dir, state, update, write, review, patch };
}

function answer(request: ChatRequest, findings: unknown[] = [], repeated = false) {
  const caller = request.caller!;
  const task = [...CHUNK_TASKS, ...GLOBAL_TASKS].find(({ name }) => caller.split("/")[1] === name);
  const value = task ? {
    checked: task.steps.map((step, i) => (caller.startsWith("c2") ? beta : alpha) + ":1 checked " + i + " " + step.slice(0, 20)),
    findings,
  } : {
    verdicts: [{ id: "f1", verdict: "confirmed", reason: "The pool minimum is two.", duplicate_of: null,
      ...(repeated ? { repeat_of: "P1", exception_holds: false } : {}) }],
  };
  const name = request.tools.at(-1)!.function.name;
  return { role: "assistant" as const, tool_calls: [{ id: "call", type: "function" as const, function: { name, arguments: JSON.stringify(value) } }] };
}

const all = ["c1/logic", "c2/logic", "global/together"];

test("entry point invalidates incremental jobs when a fallback rotates, changes or is removed", (t) => {
  const { config, inputs, state, update } = fixture(t);
  update(beta, limits(2)); // One changed file, visible to both the chunk and global reviewer.
  const program = `
    const failPrimary = Boolean(process.env.REV_ENGINE_API_FALLBACKS);
    globalThis.fetch = async (url, init) => {
      if (process.env.REV_ENGINE_API_FALLBACKS) throw new Error("unexpected inherited fallback");
      if (failPrimary && url.startsWith(process.env.RB_MODEL_BASE_URL)) return new Response(null, { status: 503 });
      const prompt = JSON.parse(init.body).messages[1].content;
      const length = Number(/exactly (\\d+) checked entries/.exec(prompt)[1]);
      const checked = Array.from({ length }, (_, i) => "${alpha}:2 checked threshold " + i);
      const submit = { name: "submit_review", arguments: JSON.stringify({ checked, findings: [] }) };
      return Response.json({ choices: [{ message: { tool_calls: [{ id: "submit", function: submit }] } }] });
    };
    await import(${JSON.stringify(new URL("../src/main.ts", import.meta.url).href)});
  `;
  const run = (fallbacks?: string) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
      encoding: "utf8", timeout: 10_000, env: {
        PATH: process.env.PATH, ...inputs, RB_HEAD: config.head,
        ...(fallbacks ? { REV_ENGINE_API_FALLBACKS: fallbacks } : {}),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const trace = readFileSync(join(dirname(inputs.RB_OUT), "swarm.json"), "utf8");
    assert.doesNotMatch(result.stderr + trace + readFileSync(state, "utf8"), /secret|alternate\.test/);
    return JSON.parse(trace).incremental.reused;
  };
  const alternate = { base_url: "https://alternate.test/v1", model: config.models[0], api_key: "alternate-secret" };
  assert.equal(run(JSON.stringify([alternate])), 0);
  assert.equal(run(JSON.stringify([alternate], null, 2)), 1);
  alternate.api_key = "new-secret";
  assert.equal(run(JSON.stringify([alternate])), 0);
  alternate.base_url += "/other";
  assert.equal(run(JSON.stringify([alternate])), 0);
  assert.equal(run(), 0);
});

test("private snapshots resume independent checked jobs, keep globals fresh and verify every proposal again", async (t) => {
  const { config, review, state, dir } = fixture(t);
  process.env.RB_CONFIG_SWARM_COPIES = "2";
  writeFileSync(config.priorJsonPath, JSON.stringify(prior));
  const first = await review(async (request) => answer(request, request.caller === "c1/logic" ? [issue] : []));
  assert.equal(first.callers.length, 9);
  assert.equal(first.result.findings.length, 1);
  assert.deepEqual(first.trace.incremental, { prepared: 0, reused: 0, saved: true });
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(dir).sort(), [".key", "review-v1.json"]);
  for (const name of readdirSync(dir)) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
  const text = readFileSync(state, "utf8");
  assert.doesNotMatch(text, /test-secret|prior-private-note|export const thresholds|model\.example\.test/);
  const saved = JSON.parse(text).state;
  assert.equal(saved.version, 1);
  assert.equal(saved.base, config.base);
  assert.equal(saved.mergeBase, config.base);
  assert.equal(saved.head, config.head);
  assert.equal(saved.chunks.length, 2);
  assert.equal(saved.files.length, 9);
  assert.equal(saved.jobs.length, 4);
  assert.equal(saved.prior[0].decision, "deferred");
  assert.equal(saved.dispositions[0].result.verdict, "confirmed");
  const next = await review(async (request) => {
    if (request.caller!.startsWith("verifier")) assert.match(request.messages[1]!.content!, /prior-private-note/);
    return answer(request, [], true);
  });
  assert.deepEqual(next.callers, ["global/together", "global/together/2", "verifier/b1v1", "verifier/b1v2", "verifier/b1v3"]);
  assert.deepEqual(next.trace.incremental, { prepared: 2, reused: 4, saved: true });
  assert.deepEqual(next.result.coverage, { completed: 9, planned: 9 });
  assert.equal(next.result.decided?.length, 1);
  assert.equal(next.result.findings.length, 0);
  assert.equal(next.trace.agents.filter((entry: { reused?: boolean }) => entry.reused).length, 4);
});

test("a fix reruns its component and all globals, and checks still hold after another rerun", async (t) => {
  const { review, update } = fixture(t);
  assert.deepEqual((await review()).callers, all);
  update(beta, limits(7));
  const second = await review();
  assert.deepEqual(second.callers, ["c2/logic", "global/together"]);
  assert.deepEqual(second.trace.incremental, { prepared: 0, reused: 1, saved: true });
  assert.deepEqual((await review()).callers, ["global/together"]);
  update("package.json", JSON.stringify({ private: true }));
  assert.deepEqual((await review()).callers, all);
  update("AGENTS.md", "New instructions\n");
  assert.deepEqual((await review()).callers, all);
});

for (const [label, dependency] of [
  ["explicit caller", 'import { connectionLimit } from "../beta/limits.js";\nexport const defaultLimit = connectionLimit(4);\n'],
  ["unknown package", 'import config from "config";\n'],
  ["dynamic import", 'export const resolve = path => import(path);\n'],
  ["ambient state", 'export const app = globalThis.app;\n'],
] as const) {
  test(label + " prevents stale coverage across a changed dependency", async (t) => {
    const { review, update } = fixture(t, dependency);
    await review();
    update(beta, limits(7));
    assert.deepEqual((await review()).callers, all);
  });
}

test("changed tests and reverse dependencies invalidate reviewers even outside the rendered context", async (t) => {
  const { review, update } = fixture(t, 'import { connectionLimit } from "../beta/limits.js";\n');
  await review();
  update(alpha, source(3));
  assert.deepEqual((await review()).callers, all);
  update(alphaTest, 'import { strictLimit } from "./source.js";\nstrictLimit(1);\n');
  assert.ok((await review()).callers.includes("c1/logic"));
});

test("matching HEAD is insufficient when the diff, rules, metadata, prior, model, configuration, prompt or working files change", async (t) => {
  const { review, config, write } = fixture(t);
  await review();
  assert.deepEqual((await review()).callers, ["global/together"]);
  const original = submitCheckedReview.function.description;
  t.after(() => { submitCheckedReview.function.description = original; });
  for (const mutate of [
    () => { config.models[0] = "different"; },
    () => { config.effort = "high"; },
    () => { config.verifierModel = "other"; },
    () => { config.nwo = "another/repo"; },
    () => { submitCheckedReview.function.description += " changed"; },
    () => writeFileSync(config.prJsonPath, JSON.stringify({ title: "A new intent" })),
    () => writeFileSync(config.priorJsonPath, JSON.stringify(prior)),
    () => writeFileSync(config.diffPath, readFileSync(config.diffPath, "utf8") + "\n"),
    () => write("ignored.js", "export const hidden = 1;\n"),
    () => write(beta, limits(20)),
  ]) {
    mutate();
    assert.deepEqual((await review()).callers, all);
  }
});

test("explicit enablement, forced review, rich context, verification and whole-change checks are required", async (t) => {
  const { review, state } = fixture(t);
  process.env.RB_CONFIG_INCREMENTAL = "off";
  await review();
  assert.equal(existsSync(state), false);
  process.env.RB_CONFIG_INCREMENTAL = "on";
  await review();
  for (const [name, value] of [["FULL_REVIEW", "on"], ["SWARM_CONTEXT", "basic"], ["SWARM_VOTES", "1"], ["SWARM_TASKS", "logic"]] as const) {
    const key = "RB_CONFIG_" + name;
    const old = process.env[key]!;
    process.env[key] = value;
    const { callers, trace } = await review();
    assert.equal(trace.incremental, undefined);
    assert.ok(callers.includes("c1/logic"));
    process.env[key] = old;
  }
});

test("a failed review never replaces complete state, and a corrupted record cannot manufacture coverage", async (t) => {
  const { review, state } = fixture(t);
  await review();
  const original = readFileSync(state, "utf8");
  await assert.rejects(review(async () => { throw new Error("offline"); }), /incomplete coverage/);
  assert.equal(readFileSync(state, "utf8"), original);
  const tampered = JSON.parse(original);
  tampered.state.jobs[0].checked = [];
  writeFileSync(state, JSON.stringify(tampered));
  assert.deepEqual((await review()).callers, all);
  writeFileSync(state, "{");
  assert.deepEqual((await review()).callers, all);
  chmodSync(state, 0o644);
  assert.deepEqual((await review()).callers, all);
});

test("refuses checkout-local state, symlink components, linked files and non-private directories", async (t) => {
  const { review, repo, dir, state } = fixture(t);
  process.env.RB_STATE_DIR = join(repo, "private");
  await review();
  assert.equal(existsSync(join(repo, "private")), false);
  symlinkSync(repo, dir);
  process.env.RB_STATE_DIR = join(dir, "private");
  await review();
  assert.equal(existsSync(join(repo, "private")), false);
  rmSync(dir);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o755);
  process.env.RB_STATE_DIR = dir;
  await review();
  assert.equal(existsSync(state), false);
  chmodSync(dir, 0o700);
  symlinkSync(join(repo, beta), state);
  await review();
  assert.equal(readFileSync(join(repo, beta), "utf8"), limits(5));
});

test("balanced runs require every planned second look before a copy can resume", async (t) => {
  const { review } = fixture(t);
  process.env.RB_CONFIG_PROFILE = "balanced";
  assert.equal((await review()).callers.length, 12);
  assert.deepEqual((await review()).callers, Array(4).fill("global/together"));
});

test("a failed optional second look completes the review but prevents reuse of that job", async (t) => {
  const { review } = fixture(t);
  process.env.RB_CONFIG_PROFILE = "balanced";
  let rounds = 0;
  const first = await review(async (request) => {
    if (request.caller === "c1/logic" && ++rounds === 4) throw new ModelError(500, "unavailable");
    return answer(request);
  });
  assert.deepEqual(first.result.coverage, { completed: 3, planned: 3 });
  const next = await review();
  assert.equal(next.trace.incremental.reused, 1);
  assert.deepEqual(next.callers, [...Array(4).fill("c1/logic"), ...Array(4).fill("global/together")]);
});

test("tool reads and evidence outside a reviewer's context require fresh investigation", async (t) => {
  const { review } = fixture(t);
  let first = true;
  const { callers } = await review(async (request) => {
    if (request.caller === "c1/logic" && first) {
      first = false;
      return { role: "assistant", tool_calls: [{ type: "function", id: "read", function: {
        name: "read_file", arguments: JSON.stringify({ path: beta, start_line: 1, line_count: 1 }),
      } }] };
    }
    const reply = answer(request);
    if (request.caller === "c2/logic" && request.messages.length === 2) {
      const submit = reply.tool_calls[0]!.function;
      submit.arguments = submit.arguments.replaceAll(beta, "README.md");
    }
    return reply;
  });
  assert.deepEqual(callers, ["c1/logic", "c1/logic", "c2/logic", "c2/logic", "global/together"]);
  assert.deepEqual((await review()).callers, all);
});

test("changing files while resuming coverage fails closed", async (t) => {
  const { review, write } = fixture(t);
  await review();
  await assert.rejects(review(async (request) => {
    if (request.caller === "global/together") write(alpha, source(100));
    return answer(request);
  }), /checkout changed during review/);
});

test("a private parent protects group-writable intermediate directories without changing their permissions", async (t) => {
  const { dir, review } = fixture(t);
  const middle = join(dir, "cache");
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(middle);
  chmodSync(middle, 0o775);
  const leaf = join(middle, "branch");
  process.env.RB_STATE_DIR = leaf;
  assert.equal((await review()).trace.incremental.saved, true);
  assert.equal(statSync(leaf).mode & 0o777, 0o700);
  assert.equal(statSync(middle).mode & 0o777, 0o775);
  assert.equal((await review()).trace.incremental.reused, 2);
  chmodSync(leaf, 0o775);
  assert.deepEqual((await review()).callers, all);
});
