import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { compare, prefixes, UPSTREAM } from "../scripts/benchmark-efficiency.ts";

const cwd = join(import.meta.dirname, "..");
const env = { ...process.env, GIT_NO_LAZY_FETCH: "1", RB_CONFIG_PROFILE: "economy" };

test("unprofiled isolates the shared prompt while preserving clean retries on both engines", (t) => {
  if (spawnSync("git", ["cat-file", "-e", UPSTREAM + "^"], { cwd, env }).status !== 0) {
    return t.skip("The offline comparison needs the pinned upstream history");
  }
  const result = JSON.parse(execFileSync(process.execPath, [
    "scripts/benchmark-efficiency.ts", "--profile", "unprofiled", "--count", "1", "--prs-only",
  ], { cwd, env, encoding: "utf8" }));
  assert.equal(result.profile, "unprofiled");
  const { original, candidate } = result;
  assert.ok(original.completed > 0);
  assert.equal(candidate.completed, original.completed);
  for (const run of [original, candidate]) {
    assert.equal(run.retries, run.completed);
    assert.equal(run.calls, 5 * run.completed);
  }
  assert.equal(candidate.outputBytes, original.outputBytes);
  assert.ok(candidate.reusableShare > 0.7 && candidate.reusableShare > original.reusableShare);
});

function replayRepo(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), "efficiency-replay-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args]);
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "base");
  return { repo, git };
}

test("replay gives each chunk its own evidence and reads large diffs for global reviewers", (t) => {
  if (spawnSync("git", ["cat-file", "-e", UPSTREAM], { cwd, env }).status !== 0) {
    return t.skip("The offline comparison needs the pinned upstream history");
  }
  const { repo, git } = replayRepo(t);
  for (const file of ["left.txt", "right.txt"]) writeFileSync(join(repo, file), ("x".repeat(350) + "\n").repeat(125));
  git("add", ".");
  git("commit", "-qm", "two large files");
  const { candidate, cases } = JSON.parse(execFileSync(process.execPath, [
    "scripts/benchmark-efficiency.ts", "--repo", repo, "--count", "1", "--scenario", "finding",
  ], { cwd, env, encoding: "utf8" }));
  const globals = cases[0].candidate.groups.find((group: { group: string }) => group.group === "global").reviewers;
  assert.equal(candidate.groups, 3);
  assert.equal(candidate.scheduled, candidate.completed);
  assert.equal(candidate.retries, 0);
  assert.equal(candidate.independentVotes, 3);
  assert.equal(candidate.calls, candidate.completed + globals + candidate.independentVotes);
});

test("replay cites the diff for unreadable or empty heads and injects findings only on real lines", (t) => {
  if (spawnSync("git", ["cat-file", "-e", UPSTREAM], { cwd, env }).status !== 0) {
    return t.skip("The offline comparison needs the pinned upstream history");
  }
  const { repo, git } = replayRepo(t);
  symlinkSync("missing", join(repo, "link.ts"));
  git("add", ".");
  git("commit", "-qm", "dangling link only");
  writeFileSync(join(repo, "empty"), "");
  symlinkSync("empty", join(repo, "first.ts"));
  writeFileSync(join(repo, "normal.txt"), ("x".repeat(350) + "\n").repeat(250));
  git("add", ".");
  git("commit", "-qm", "link to empty file before a large readable change");
  const replay = (scenario: string) => JSON.parse(execFileSync(process.execPath, [
    "scripts/benchmark-efficiency.ts", "--repo", repo, "--count", "2", "--scenario", scenario,
  ], { cwd, env, encoding: "utf8" }));
  const clean = replay("clean");
  assert.equal(clean.changes, 2);
  const globals = clean.cases[0].candidate.groups.find((group: { group: string }) => group.group === "global").reviewers;
  assert.equal(clean.candidate.calls, clean.candidate.completed + globals);
  const finding = replay("finding");
  assert.equal(finding.changes, 1);
  assert.equal(finding.cases[0].head, clean.cases[0].head);
  assert.equal(finding.candidate.independentVotes, 3);
  for (const run of [clean, finding]) {
    assert.equal(run.candidate.scheduled, run.candidate.completed);
    assert.equal(run.candidate.retries, 0);
  }
});

test("the common prefix counts UTF-8 bytes per group and charges the first cold reviewer", () => {
  const prompts = new Map([
    ["global/tests", Buffer.from("abc")], ["c1/callers", Buffer.from("é_abc")],
    ["c1/logic", Buffer.from("é_abx")], ["c2/fit", Buffer.from("abc")],
    ["c1/fit", Buffer.from("é_")], ["global/risk", Buffer.from("abcx")],
  ]);
  assert.deepEqual(prefixes(prompts), [
    { group: "c1", reviewers: 3, initialBytes: 15, prefixBytes: 3, reusableBytes: 6 },
    { group: "c2", reviewers: 1, initialBytes: 3, prefixBytes: 0, reusableBytes: 0 },
    { group: "global", reviewers: 2, initialBytes: 7, prefixBytes: 3, reusableBytes: 3 },
  ]);
});

function fixture(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), "efficiency-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const original = join(parent, "old");
  const candidate = join(parent, "new");
  const pr = { repo: "https://github.com/demo/project", base: "a", head: "b" };
  const put = (dir: string, file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));
  for (const dir of [original, candidate]) {
    mkdirSync(join(dir, "out"), { recursive: true });
    put(dir, "out/findings.json", {
      pr, findings: [{ message: "omit the source" }, {}],
      usage: { prompt_tokens: 90, cached_tokens: 0, completion_tokens: 10, time_in_ms: 25, cost_usd: 1 },
    });
  }
  return { original, candidate, pr, put };
}

test("paired live runs use manual one-to-one matches and count unique reviewers and votes", (t) => {
  const { original, candidate, put } = fixture(t);
  put(candidate, "out/swarm.json", {
    agents: [
      { caller: "a", status: "failed", attempts: 1 }, { caller: "a", status: "empty", attempts: 1 },
      { caller: "b", status: "ok", attempts: 1 }, { caller: "c", status: "skipped", attempts: 0 },
    ],
    final: [{ findingId: "f1" }, { findingId: "f2" }],
    verification: [{ findingId: "f1", ballots: [
      { voter: "v1", verdict: "confirmed" }, { voter: "v2", verdict: "uncertain" },
      { voter: "v1", verdict: "confirmed" }, { voter: "v3", verdict: null },
    ] }, { findingId: "f2", ballots: [{ voter: "v1", verdict: "rejected" }] }],
  });
  put(candidate, "out/inference.json", {
    summary: { inputTokens: 500, cachedTokens: 450, outputTokens: 50, actualUsd: 0.4, estimatedUsd: null },
  });
  const result = compare(original, candidate, {
    expected: [{ id: "one", severity: "medium" }, { id: "two", severity: "high" }],
    original: ["one", null], candidate: ["two", "one"],
  });
  assert.deepEqual(result.original.quality, { confirmed: 1, expected: 2, falsePositives: 1, recall: 0.5, highRecall: 0 });
  assert.equal(result.original.cacheHitRate, null);
  assert.equal(result.original.usdPerConfirmed, 1);
  assert.equal(result.candidate.quality?.highRecall, 1);
  assert.equal(result.candidate.usdPerConfirmed, 0.2);
  assert.equal(result.candidate.cacheHitRate, 0.9);
  assert.equal(result.candidate.uncachedTokens, 50);
  assert.deepEqual(result.candidate.coverage, {
    scheduled: 3, completed: 2, retries: 1, candidatesChecked: 2, independentVotes: 3, checkedByMultiple: 1,
  });
  assert.deepEqual(result.candidate.labeledVotes, { right: 1, wrong: 1, agreement: 0.5 });
  assert.doesNotMatch(JSON.stringify(result), /omit the source|demo\/project/);
});

test("a failed CLI run cannot claim stale coverage, and missing accounting stays unknown", (t) => {
  const { original, candidate, put, pr } = fixture(t);
  put(original, "run.json", { meta: { ...pr, attempts: [{}, {}], exit: 1, seconds: 5 } });
  put(candidate, "out/inference.json", { summary: { inputTokens: null, cachedTokens: null, actualUsd: null } });
  const result = compare(original, candidate);
  assert.equal(result.original.failed, true);
  assert.equal(result.original.durationMs, 5000);
  assert.equal(result.original.findings, null);
  assert.equal(result.original.coverage, null);
  assert.equal(result.candidate.quality, null);
  assert.equal(result.candidate.uncachedTokens, null);
  assert.equal(result.candidate.inputTokens, null);
  assert.equal(result.candidate.actualUsd, null);
});

test("comparison keeps partial reviewer and ballot coverage and explicit unknown cache metrics", (t) => {
  const { original, candidate, put, pr } = fixture(t);
  put(original, "out/inference.json", { summary: {
    inputTokens: 100, cachedTokens: 50, uncachedTokens: null, cacheHitRate: null,
    coverage: { completed: 7, planned: 7 },
  } });
  put(candidate, "run.json", { meta: {
    ...pr, exit: 1, seconds: 25, inference: {
      inputTokens: null, cachedTokens: null, uncachedTokens: 38, coverage: { completed: 6, planned: 7 },
    },
  } });
  const result = compare(original, candidate);
  assert.equal(result.original.uncachedTokens, null);
  assert.equal(result.original.cacheHitRate, null);
  assert.deepEqual(result.original.reviewCoverage, { completed: 7, planned: 7 });
  assert.equal(result.candidate.failed, true);
  assert.equal(result.candidate.coverage, null);
  assert.deepEqual(result.candidate.reviewCoverage, { completed: 6, planned: 7 });
  assert.equal(result.candidate.uncachedTokens, 38);
  assert.equal(result.candidate.cacheHitRate, null);
});

test("incompatible runs or duplicate labels cannot produce a score", (t) => {
  const { original, candidate, put, pr } = fixture(t);
  assert.throws(() => compare(original, candidate, {
    expected: [{ id: "a", severity: "high" }], original: ["a", "a"], candidate: [null, "a"],
  }), /labels/);
  put(candidate, "out/findings.json", { pr: { ...pr, head: "changed" }, findings: [] });
  assert.throws(() => compare(original, candidate), /same repository/);
});
