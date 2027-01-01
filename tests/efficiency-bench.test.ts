import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { compare, prefixes } from "../scripts/benchmark-efficiency.ts";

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

test("incompatible runs or duplicate labels cannot produce a score", (t) => {
  const { original, candidate, put, pr } = fixture(t);
  assert.throws(() => compare(original, candidate, {
    expected: [{ id: "a", severity: "high" }], original: ["a", "a"], candidate: [null, "a"],
  }), /labels/);
  put(candidate, "out/findings.json", { pr: { ...pr, head: "changed" }, findings: [] });
  assert.throws(() => compare(original, candidate), /same repository/);
});
