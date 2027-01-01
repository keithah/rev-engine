import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Inference, normalizeUsage } from "../src/inference.ts";
import { apiFallbacks, createChat, emptyUsage, ModelError, retryAfterMs, type ChatRequest } from "../src/llm.ts";

const complete = { succeeded: true, coverage: { completed: 2, planned: 2 }, confirmedFindings: 2 };
const request: ChatRequest = { model: "example/model", caller: "s1", messages: [], tools: [], timeoutMs: 5_000 };
const primary = { apiKey: "primary-secret", baseUrl: "https://primary.test/v1", effort: "high" };
const alternate = { api_key: "alternative-secret", base_url: "https://second.test/v1", model: request.model };
const fallbacks = apiFallbacks(JSON.stringify([alternate]));
const reply = (usage: unknown = {}) => Response.json({ choices: [{ message: { content: "ok" } }], usage });

test("DeepSeek hit/miss and reasoning counts are components, even if the endpoint also reports standard details", () => {
  const usage = normalizeUsage({
    prompt_tokens: 80, prompt_cache_hit_tokens: 55, prompt_cache_miss_tokens: 25,
    prompt_tokens_details: { cached_tokens: 55, cache_write_tokens: 20 },
    completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 20 }, cost: 0,
  });
  assert.deepEqual(usage, {
    inputTokens: 80, cachedTokens: 55, uncachedTokens: 25, cacheWriteTokens: 20,
    outputTokens: 40, reasoningTokens: 20, actualUsd: 0,
  });
  assert.equal(normalizeUsage({ prompt_cache_hit_tokens: 55, prompt_cache_miss_tokens: 25 }).inputTokens, 80);
  assert.equal(normalizeUsage({ prompt_tokens: 80, prompt_cache_miss_tokens: 25 }).cachedTokens, 55);
  assert.equal(normalizeUsage({ prompt_tokens: 80, prompt_cache_hit_tokens: 100 }).uncachedTokens, null);
  assert.equal(normalizeUsage({ prompt_tokens: 80 }).uncachedTokens, null);
  assert.ok(Object.values(normalizeUsage({ cost: -1, prompt_tokens: Infinity, completion_tokens: "0" })).every((n) => n === null));
});

test("usage is weighted across chat and Responses, with specific prices, cache writes and allowance consumption", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rev-inference-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inference = new Inference(JSON.stringify({
    [request.model]: { input: 10, cached: 10, output: 10 },
    ["https://primary.test/" + request.model]: { input: 2, cached: 1, output: 4, write: 3, allowance: 1_000 },
  }));
  const chat = createChat({ ...primary, inference, usage: emptyUsage(), fetchImpl: async () => reply({
    prompt_tokens: 100, prompt_cache_hit_tokens: 50, cache_write_tokens: 5, completion_tokens: 10, cost: 0.002, ttft_ms: 1,
  }) });
  await chat({ ...request, messages: [{ role: "user", content: "private data" }] });
  const responses = createChat({ ...primary, api: "responses", inference, usage: emptyUsage(), fetchImpl: async () => Response.json({
    output: [], usage: {
      input_tokens: 900, input_tokens_details: { cached_tokens: 900, cache_write_tokens: 0 },
      output_tokens: 20, output_tokens_details: { reasoning_tokens: 4 }, cost: 0.008,
    },
  }) });
  await responses({ ...request, caller: "verifier (reviewer)" });
  const path = join(dir, "summary.json");
  const summary = await inference.write(path, complete);
  assert.match(summary, /95.0% cached/);
  const raw = readFileSync(path, "utf8");
  const csv = readFileSync(join(dir, "summary.csv"), "utf8");
  assert.doesNotMatch(raw + csv, /primary-secret|private data|\/v1/);
  assert.equal(csv.trim().split("\n").length, 3);
  const report = JSON.parse(raw);
  assert.equal(report.summary.cacheHitRate, 0.95);
  assert.equal(report.summary.reasoningTokens, null);
  assert.equal(report.summary.observed.reasoningTokens, 4);
  assert.equal(report.summary.outputTokens, 30);
  assert.equal(report.summary.actualUsd, 0.01);
  assert.equal(report.summary.costPerConfirmedFindingUsd, 0.005);
  assert.equal(report.summary.estimatedUsd, (50 * 1 + 45 * 2 + 5 * 3 + 10 * 4 + 900 * 1 + 20 * 4) / 1e6);
  assert.equal(report.byPhase.verifier.cachedTokens, 900);
  assert.equal(report.byCaller.s1.inputTokens, 100);
  assert.equal(report.byModel[request.model].inputTokens, 1000);
  assert.equal(report.attempts[0].ttftMs, 1);
  assert.equal(report.attempts[1].ttftMs, null);
  assert.deepEqual(report.allowances, [{ key: "https://primary.test/example/model", allowance: 1000, used: 1030, remaining: 0, overage: 30 }]);
});

test("invalid or missing prices never imply free usage", async () => {
  for (const value of ["null", "[]", "{", '{"name":{"input":1,"cached":2,"output":-2}}', '{"name":{"input":1,"cached":2,"output":3,"allowance":1.1}}']) {
    assert.throws(() => new Inference(value), /RB_CONFIG_PRICING/);
  }
  const inference = new Inference(JSON.stringify({ [request.model]: { input: 1, cached: 0, output: 2, allowance: 1000 } }));
  const chat = createChat({ ...primary, usage: emptyUsage(), inference, fetchImpl: async () => reply({ prompt_tokens: 20, completion_tokens: 3 }) });
  await chat(request);
  const report = inference.report(complete);
  assert.equal(report.summary.actualUsd, null);
  assert.equal(report.summary.estimatedUsd, null);
  assert.equal(report.summary.costPerConfirmedFindingUsd, null);
  assert.equal(report.summary.cacheHitRate, null);
  assert.equal(report.allowances[0]!.remaining, 977);
});

test("Retry-After supports seconds and dates and bounds retries by the request deadline", async () => {
  assert.equal(retryAfterMs("3"), 3000);
  assert.equal(retryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:58 GMT")), 2000);
  assert.equal(retryAfterMs("unknown"), undefined);
  let count = 0;
  const chat = createChat({
    ...primary, usage: emptyUsage(), optimized: true, fetchImpl: async () => {
      count++;
      return new Response("sensitive", { status: 429, headers: { "retry-after": "120" } });
    },
  });
  await assert.rejects(chat(request), (error: unknown) => error instanceof ModelError && error.status === 429 && error.retryAfterMs === 120_000 && !error.message.includes("sensitive"));
  await assert.rejects(chat(request), /cooling down/);
  assert.equal(count, 1);
});

test("local circuit cooldown counts toward request latency but not the scheduler queue", async () => {
  const inference = new Inference();
  let calls = 0;
  const chat = createChat({
    ...primary, usage: emptyUsage(), inference, optimized: true,
    fetchImpl: async () => ++calls === 1
      ? new Response(null, { status: 429, headers: { "retry-after": "2" } })
      : reply(),
  });
  await chat(request);
  const retry = inference.attempts[1]!;
  assert.equal(retry.status, "success");
  assert.ok(retry.requestLatencyMs >= 1_900);
  assert.ok(retry.queueMs < 500);
  assert.ok(retry.requestLatencyMs - retry.latencyMs >= 1_900);
});

test("only failed requests fail over, respecting the open circuit, endpoint credentials and same-model constraint", async () => {
  const inference = new Inference();
  const requests: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
  const chat = createChat({
    ...primary, usage: emptyUsage(), inference, fallbacks, extraBody: { metadata: { label: "local" } },
    extraBodyByModel: { example: { secret: true } },
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      if (requests.length === 1) return reply({ prompt_tokens: 5, cost: 0.01 });
      if (requests.length === 2) return Response.json({ error: "primary-secret", usage: { prompt_tokens: 7 } }, { status: 429, headers: { "retry-after": "120" } });
      return reply({ prompt_tokens: 50, cost: 0.02 });
    },
  });
  await chat(request);
  await chat({ ...request, extraBody: { provider: { only: ["preferred"] } }, messages: [{ role: "user", content: "source" }] });
  await chat(request);
  assert.deepEqual(requests.map((r) => r.auth), ["Bearer primary-secret", "Bearer primary-secret", "Bearer alternative-secret", "Bearer alternative-secret"]);
  assert.ok(requests[1]!.body.provider);
  assert.equal(requests[2]!.url, "https://second.test/v1/chat/completions");
  assert.equal(requests[2]!.body.reasoning_effort, "high");
  assert.equal(requests[2]!.body.model, request.model);
  for (const key of ["provider", "metadata", "secret"]) assert.ok(!(key in requests[2]!.body));
  await assert.rejects(chat({ ...request, model: "other/model" }), /cooling down/);
  assert.equal(requests.length, 4);
  const report = inference.report(complete);
  assert.doesNotMatch(JSON.stringify(report), /secret|source/);
  assert.equal(report.summary.retries, 1);
  assert.equal(report.summary.wasted, 1);
  assert.equal(report.summary.inputTokens, 112);
  assert.equal(report.summary.actualUsd, null);
  assert.equal(report.summary.observed.actualUsd, 0.05);
  assert.equal(report.fallback.actualUsd, 0.04);
  assert.equal(report.byProvider["https://primary.test"]!.attempts, 2);
});

test("configuration errors and non-provider failures do not expose secrets, retry or send code to another host", async () => {
  const invalid = [{ ...alternate, base_url: "https://secret:token@bad.example/" }, { ...alternate, base_url: "http://remote.example/" }];
  for (const raw of ["secret", ...invalid.map((entry) => JSON.stringify([entry])), JSON.stringify(Array(4).fill(alternate))]) {
    assert.throws(() => apiFallbacks(raw), (err: unknown) => err instanceof Error && !/secret|token|example/.test(err.message));
  }
  for (const failure of [
    () => Response.json({ error: { code: "invalid_request", message: "secret" } }),
    () => new Response("secret", { status: 401 }),
    () => { throw new Error("invalid options: secret"); },
  ]) {
    let count = 0;
    const chat = createChat({ ...primary, usage: emptyUsage(), fallbacks, fetchImpl: async () => { count++; return failure(); } });
    await assert.rejects(chat(request), (error: unknown) => error instanceof Error && !error.message.includes("secret"));
    assert.equal(count, 1);
  }
});

test("a slow request can finish, and cancellation interrupts an in-flight hedge without failover", async () => {
  const inference = new Inference();
  const slow = createChat({
    ...primary, usage: emptyUsage(), inference, optimized: true,
    fetchImpl: async (_, init) => { await sleep(20, undefined, { signal: init?.signal ?? undefined }); return reply({ completion_tokens: 10 }); },
  });
  assert.equal((await slow(request)).content, "ok");
  assert.ok(inference.attempts[0]!.outputTokensPerSecond! > 0);
  const controller = new AbortController();
  const losing = createChat({
    ...primary, usage: emptyUsage(), inference, fallbacks,
    fetchImpl: async (_, init) => {
      controller.abort(new Error("secret"));
      await sleep(1_000, undefined, { signal: init?.signal ?? undefined });
      return reply();
    },
  });
  await assert.rejects(losing({ ...request, hedged: true, signal: controller.signal }), { name: "AbortError", message: "model request cancelled" });
  const report = inference.report(complete);
  assert.equal(report.summary.attempts, 2);
  assert.equal(report.summary.hedges, 1);
  assert.equal(report.summary.cancelled, 1);
  assert.equal(report.fallback.attempts, 0);
});

test("a per-attempt timeout leaves time for another host, and abort interrupts retry backoff", async () => {
  const inference = new Inference();
  const slow = createChat({
    ...primary, usage: emptyUsage(), inference, fallbacks,
    fetchImpl: async (url, init) => {
      if (String(url).includes("primary")) await sleep(2_000, undefined, { signal: init?.signal ?? undefined });
      return reply();
    },
  });
  assert.equal((await slow({ ...request, attemptTimeoutMs: 50 })).content, "ok");
  assert.deepEqual(inference.attempts.map((row) => row.status), ["timeout", "success"]);
  const controller = new AbortController();
  let count = 0;
  const broken = createChat({
    ...primary, usage: emptyUsage(), optimized: true, fetchImpl: async () => {
      count++;
      setTimeout(() => controller.abort(), 15);
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(broken({ ...request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(count, 1);
});
