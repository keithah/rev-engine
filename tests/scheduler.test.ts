import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { hedge } from "../experiments/prototypes/swarm/review.ts";
import { Inference } from "../src/inference.ts";
import { createChat, emptyUsage } from "../src/llm.ts";
import { ProviderCooling, schedule } from "../src/scheduler.ts";

const keys = [
  "RB_CONFIG_SWARM_CONCURRENCY", "RB_CONFIG_PROVIDER_CONCURRENCY", "RB_CONFIG_RPM", "RB_CONFIG_TPM",
  "RB_CONFIG_PROVIDER_LIMITS", "RB_CONFIG_CACHE_AWARE", "RB_SCHEDULER_DIR",
];

function configure(t: TestContext, settings: Record<string, string>): void {
  const saved = { ...process.env };
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, settings);
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function request(provider: string) {
  return { provider: `https://${provider}.test`, model: "example", caller: "seat", tokens: 5, signal: AbortSignal.timeout(5_000) };
}

test("no limits or prefix gate by default", async (t) => {
  configure(t, {});
  const input = { ...request("legacy"), cacheGroup: "common" };
  let calls = 0;
  const work = () => schedule(input, async () => ++calls);
  const all = Promise.all([work(), work()]);
  assert.equal(calls, 2);
  assert.deepEqual(await all, [1, 2]);
});

test("global and per-origin concurrency preserve every seat and override the endpoint default", async (t) => {
  configure(t, {
    RB_CONFIG_SWARM_CONCURRENCY: "5", RB_CONFIG_PROVIDER_CONCURRENCY: "2",
    RB_CONFIG_PROVIDER_LIMITS: JSON.stringify({ "https://extra.test": { concurrency: 4 } }),
  });
  const active = { basic: 0, extra: 0 };
  let peak = 0, extraPeak = 0;
  const calls = Array.from({ length: 25 }, (_, i) => {
    const host = i % 2 === 0 ? "basic" : "extra";
    return schedule(request(host), async () => {
      active[host]++;
      peak = Math.max(peak, active.basic + active.extra);
      extraPeak = Math.max(extraPeak, active.extra);
      assert.ok(active.basic <= 2 && active.extra <= 4);
      await delay(10);
      active[host]--;
      return i;
    });
  });
  assert.deepEqual(await Promise.all(calls), calls.map((_, i) => i));
  assert.equal(peak, 5);
  assert.ok(extraPeak >= 3);
});

test("one real leader per provider/model/prefix, then independent parallel calls", async (t) => {
  configure(t, { RB_CONFIG_CACHE_AWARE: "on" });
  const input = { ...request("first"), cacheGroup: "shared" };
  const leader = gate();
  const followers = gate();
  const started: number[] = [];
  const calls = [input, input, input, { ...input, model: "other" }, { ...input, cacheGroup: "other" },
    { ...input, provider: "https://second.test" }].map((job, index) => schedule(job, async () => {
      started.push(index);
      if (index === 0) await leader.promise;
      if (index === 1) await followers.promise;
      return index;
    }));
  await Promise.all(calls.slice(3));
  assert.deepEqual(started, [0, 3, 4, 5]);
  leader.resolve();
  assert.equal(await calls[2], 2);
  followers.resolve();
  assert.deepEqual(await Promise.all(calls), [0, 1, 2, 3, 4, 5]);
});

test("a failed leader does not mark a prefix warm, and queued aborts never run", async (t) => {
  configure(t, { RB_CONFIG_CACHE_AWARE: "on" });
  const input = { ...request("failed"), cacheGroup: "same" };
  const retry = gate();
  const entered = gate();
  const failure = schedule(input, async () => { throw new Error("failed"); });
  const successor = schedule(input, async () => { entered.resolve(); await retry.promise; });
  const controller = new AbortController();
  let sent = false;
  const cancelled = schedule({ ...input, signal: controller.signal }, async () => { sent = true; });
  await assert.rejects(failure, /failed/);
  await entered.promise;
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  retry.resolve();
  await successor;
  assert.equal(sent, false);
});

test("verifiers and whole-change work get a bounded priority boost over recent seats", async (t) => {
  configure(t, { RB_CONFIG_SWARM_CONCURRENCY: "1" });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const order: string[] = [];
  const enqueue = (caller: string) => schedule({ ...request("priority"), caller }, async () => order.push(caller));
  const old = enqueue("old");
  clock += 3_000;
  await Promise.all([old, enqueue("new"), enqueue("global/whole"), enqueue("verifier/b1v1")]);
  assert.deepEqual(order, ["old", "verifier/b1v1", "global/whole", "new"]);
});

test("rolling request and token budgets are per provider and expire exactly at one minute", async (t) => {
  configure(t, { RB_CONFIG_RPM: "1", RB_CONFIG_PROVIDER_LIMITS: JSON.stringify({ "https://tokens.test": { rpm: 10, tpm: 9 } }) });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const starts: string[] = [];
  const enqueue = (host: string) => schedule(request(host), async () => starts.push(host));
  await Promise.all([enqueue("tokens"), enqueue("rate")]);
  const pending = [enqueue("tokens"), enqueue("rate")];
  clock += 59_999;
  await enqueue("other");
  assert.deepEqual(starts, ["tokens", "rate", "other"]);
  clock++;
  await Promise.all(pending);
  assert.deepEqual(starts.slice(3), ["tokens", "rate"]);
  await assert.rejects(schedule({ ...request("tokens"), tokens: 10 }, async () => assert.fail()), /TPM/);
});

test("overload halves concurrency, observes Retry-After, and leaves other endpoints available", async (t) => {
  configure(t, { RB_CONFIG_PROVIDER_CONCURRENCY: "4" });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const input = request("pressure");
  const hold = gate();
  const failure = schedule(input, async () => { throw Object.assign(new Error(), { status: 429, retryAfterMs: 7_000 }); });
  const ongoing = Array.from({ length: 3 }, () => schedule(input, () => hold.promise));
  await assert.rejects(failure, { status: 429 });
  const go = gate();
  let starts = 0;
  const pending = Array.from({ length: 4 }, () => schedule(input, async () => { starts++; await go.promise; }));
  hold.resolve();
  await Promise.all(ongoing);
  clock += 6_999;
  await schedule(request("healthy"), async () => {});
  assert.equal(starts, 0);
  clock++;
  await schedule(request("healthy"), async () => {});
  assert.equal(starts, 2);
  go.resolve();
  await Promise.all(pending);
  assert.equal(starts, 4);
});

test("failover can leave a cooling queue immediately without consuming another reservation", async (t) => {
  configure(t, { RB_CONFIG_PROVIDER_CONCURRENCY: "1", RB_CONFIG_RPM: "2" });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const input = { ...request("route"), reroute: true };
  const failure = schedule(input, async () => { throw Object.assign(new Error(), { status: 429, retryAfterMs: 4_000 }); });
  const reroute = (ms: number) => assert.rejects(schedule(input, async () => assert.fail()),
    (error: unknown) => error instanceof ProviderCooling && error.retryAfterMs === ms);
  await Promise.all([assert.rejects(failure, { status: 429 }), reroute(4_000)]);
  clock += 500;
  await reroute(3_500);
  clock += 3_500;
  assert.equal(await schedule(input, async () => "ok"), "ok");
});

test("invalid limits fail before dispatch and do not echo configuration", async (t) => {
  configure(t, { RB_CONFIG_RPM: "-2" });
  await assert.rejects(schedule(request("invalid"), async () => assert.fail()), /RB_CONFIG_RPM/);
  delete process.env.RB_CONFIG_RPM;
  for (const value of ["secret", '{"https://secret.test":{"tpm":0}}', '{"https://secret.test":{"rpm":"1"}}']) {
    process.env.RB_CONFIG_PROVIDER_LIMITS = value;
    await assert.rejects(schedule(request("invalid"), async () => assert.fail()),
      (error: Error) => error.message.includes("RB_CONFIG_PROVIDER_LIMITS") && !error.message.includes("secret"));
  }
});

const child = `
  import { schedule } from ${JSON.stringify(new URL("../src/scheduler.ts", import.meta.url).href)};
  import { openSync, closeSync, unlinkSync } from "node:fs";
  import { setTimeout as delay } from "node:timers/promises";
  const input = { provider: "https://private-host.test", caller: "private-caller", model: "private-model",
    cacheGroup: "private-group", signal: AbortSignal.timeout(8000), tokens: 5 };
`;

function shared(t: TestContext): string {
  const parent = mkdtempSync(join(tmpdir(), "scheduler-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dir = join(parent, "shared");
  configure(t, { RB_SCHEDULER_DIR: dir, RB_CONFIG_CACHE_AWARE: "on" });
  return dir;
}

const call = { model: "example", caller: "seat", tools: [], messages: [], timeoutMs: 2_000 };
const primary = { apiKey: "primary", baseUrl: "https://private-host.test/v1", effort: null };
const alternate = { apiKey: "alternate", baseUrl: "https://other.test/v1", model: call.model };
const reply = () => Response.json({ choices: [{ message: { content: "ok" } }] });

for (const failure of [false, true]) {
  test(`a queued hedge ${failure ? "runs after failure" : "never reaches the provider after success"}`, async (t) => {
    configure(t, { RB_CONFIG_SWARM_CONCURRENCY: "1", RB_CONFIG_RPM: "2" });
    const inference = new Inference();
    const hedges = { count: 0 };
    let sent = 0;
    const chat = createChat({
      ...primary, baseUrl: `https://queued-${failure}.test`, usage: emptyUsage(), inference, optimized: true,
      fetchImpl: async () => {
        if (++sent === 1) {
          await delay(30);
          if (failure) return new Response(null, { status: 400 });
        }
        return reply();
      },
    });
    assert.equal((await hedge(chat, 5, hedges)(call)).content, "ok");
    assert.equal(hedges.count, 1);
    assert.equal(sent, failure ? 2 : 1);
    assert.deepEqual(inference.attempts.map((row) => row.hedged), failure ? [false, true] : [false]);
    // A cancelled waiter must leave the second RPM slot for another job.
    if (!failure) assert.equal((await chat(call)).content, "ok");
  });
}

test("a shared 429 beyond the deadline fails queued single-provider reviews without another attempt", async (t) => {
  shared(t);
  process.env.RB_CONFIG_SWARM_CONCURRENCY = "5";
  process.env.RB_CONFIG_PROVIDER_CONCURRENCY = "3";
  const inference = new Inference();
  let sent = 0;
  // Separate clients have independent circuits. The cold prefix queues the second behind the first.
  const review = () => createChat({
    ...primary, usage: emptyUsage(), inference, optimized: true,
    fetchImpl: async () => {
      sent++;
      return new Response(null, { status: 429, headers: { "retry-after": "120" } });
    },
  })({ ...call, cacheGroup: "cold" });
  await Promise.all([
    assert.rejects(review(), { status: 429 }),
    assert.rejects(review(), { status: 503, message: "model providers cooling down" }),
  ]);
  assert.equal(sent, 1);
  assert.deepEqual(inference.attempts.map((row) => [row.attempt, row.httpStatus]), [[1, 429]]);
});

test("single-provider calls wait out a short shared cooldown before their first attempt", async (t) => {
  configure(t, { RB_CONFIG_PROVIDER_CONCURRENCY: "1", RB_CONFIG_RPM: "2" });
  for (const optimized of [true, false]) {
    const input = request(optimized ? "optimized-wait" : "legacy-wait");
    const resume = Date.now() + 50;
    await assert.rejects(schedule(input, async () => {
      throw Object.assign(new Error(), { status: 429, retryAfterMs: 50 });
    }), { status: 429 });
    const inference = new Inference();
    const chat = createChat({
      ...primary, baseUrl: input.provider, usage: emptyUsage(), inference, optimized,
      fetchImpl: async () => { assert.ok(Date.now() >= resume); return reply(); },
    });
    assert.equal((await chat(call)).content, "ok");
    assert.deepEqual(inference.attempts.map((row) => row.attempt), [1]);
  }
});

test("a 429 reroutes a waiting call without counting an unsent attempt or losing queue time", async (t) => {
  configure(t, { RB_CONFIG_PROVIDER_CONCURRENCY: "1" });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const inference = new Inference();
  const sent: string[] = [];
  const chat = createChat({
    ...primary, baseUrl: "https://overlap.test/v1", usage: emptyUsage(), inference, fallbacks: [alternate],
    fetchImpl: async (url) => {
      sent.push(new URL(String(url)).hostname);
      if (sent.length > 1) return reply();
      clock += 100;
      return new Response(null, { status: 429, headers: { "retry-after": "120" } });
    },
  });
  const results = await Promise.all([chat(call), chat({ ...call, caller: "queued" })]);
  assert.deepEqual(results.map((result) => result.content), ["ok", "ok"]);
  assert.deepEqual(sent, ["overlap.test", "other.test", "other.test"]);
  const attempts = inference.attempts;
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts.filter((row) => row.caller === "seat").map((row) => row.attempt), [1, 2]);
  const queued = attempts.find((row) => row.caller === "queued")!;
  assert.equal(queued.attempt, 1);
  assert.equal(queued.fallback, true);
  assert.equal(queued.queueMs, 100);
});

test("a shared cooldown from another process reroutes the first call and updates the local circuit", async (t) => {
  shared(t);
  const script = child + `
    await schedule(input, async () => {
      throw Object.assign(new Error(), { status: 429, retryAfterMs: 120_000 });
    }).catch((error) => { if (error.status !== 429) throw error; });
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 10_000 });
  const inference = new Inference();
  const sent: string[] = [];
  const chat = createChat({
    ...primary, usage: emptyUsage(), inference, fallbacks: [alternate],
    fetchImpl: async (url) => { sent.push(String(url)); return reply(); },
  });
  assert.equal((await chat(call)).content, "ok");
  await assert.rejects(chat({ ...call, model: "different" }), /cooling down/);
  assert.deepEqual(sent, [alternate.baseUrl + "/chat/completions"]);
  assert.deepEqual(inference.attempts.map((row) => [row.attempt, row.fallback]), [[1, true]]);
});

test("an alternate in cooldown cannot bypass the failed origin's backoff or deadline", async (t) => {
  configure(t, { RB_CONFIG_PROVIDER_CONCURRENCY: "1" });
  await assert.rejects(schedule(request("cooling"), async () => {
    throw Object.assign(new Error(), { status: 429, retryAfterMs: 120_000 });
  }), { status: 429 });
  const inference = new Inference();
  const chat = createChat({
    ...primary, usage: emptyUsage(), inference, fallbacks: [{ ...alternate, baseUrl: "https://cooling.test/v1" }],
    fetchImpl: async () => new Response(null, { status: 500 }),
  });
  await assert.rejects(chat({ ...call, timeoutMs: 500 }), { status: 500 });
  assert.deepEqual(inference.attempts.map((row) => row.provider), ["https://private-host.test"]);
});

test("abort and timeout in the queue never start HTTP attempts, even with failover", async (t) => {
  configure(t, { RB_CONFIG_SWARM_CONCURRENCY: "1" });
  const entered = gate(), release = gate();
  const holding = schedule(request("busy"), async () => { entered.resolve(); await release.promise; });
  const inference = new Inference();
  const chat = createChat({
    ...primary, usage: emptyUsage(), inference, fallbacks: [alternate],
    fetchImpl: async () => assert.fail("unexpected HTTP attempt"),
  });
  try {
    await entered.promise;
    const controller = new AbortController();
    const pending = chat({ ...call, signal: controller.signal, hedged: true });
    await delay(10);
    controller.abort(new Error("private reason"));
    await assert.rejects(pending, { name: "AbortError", message: "model request cancelled" });
    await assert.rejects(chat({ ...call, timeoutMs: 30 }), { status: 408 });
  } finally {
    release.resolve();
    await holding;
  }
  assert.deepEqual(inference.attempts, []);
});

test("a circuit opening in the queue preserves RPM and only its probe can declare recovery", async (t) => {
  configure(t, { RB_CONFIG_PROVIDER_CONCURRENCY: "2", RB_CONFIG_RPM: "6" });
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const stale = gate(), probe = gate(), entered = gate();
  const inference = new Inference();
  let sent = 0;
  const chat = createChat({
    ...primary, baseUrl: "https://circuit.test/v1", usage: emptyUsage(), inference, optimized: true,
    fetchImpl: async () => {
      switch (++sent) {
        case 1: await stale.promise; break;
        case 2: case 3: case 4: return new Response(null, { status: 500 });
        case 5: entered.resolve(); await probe.promise; break;
      }
      return reply();
    },
  });
  const old = chat({ ...call, timeoutMs: 60_000 });
  const short = { ...call, timeoutMs: 200 };
  await Promise.all([
    ...Array.from({ length: 3 }, () => assert.rejects(chat(short), { status: 500 })),
    assert.rejects(chat(short), /cooling down/),
  ]);
  clock += 15_000;
  const recovery = chat(call);
  await entered.promise;
  try {
    stale.resolve();
    await old;
    await assert.rejects(chat(short), /cooling down/);
  } finally {
    probe.resolve();
    await recovery;
  }
  assert.equal((await chat(call)).content, "ok");
  assert.equal(sent, 6);
  assert.equal(inference.attempts.length, 6);
});

test("simultaneous Node processes create private state and share the global cap", async (t) => {
  const dir = shared(t);
  process.env.RB_CONFIG_SWARM_CONCURRENCY = "1";
  const script = child + `
    for (let i = 0; i < 3; i++) {
      await schedule(input, async () => {
        const marker = process.env.RB_SCHEDULER_DIR + "/active";
        closeSync(openSync(marker, "wx"));
        await delay(40);
        unlinkSync(marker);
      });
    }
  `;
  await Promise.all(Array.from({ length: 3 }, () =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 10_000 })));
  const file = join(dir, "scheduler-v1.sqlite");
  if (process.getuid) {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  assert.ok(!readFileSync(file).includes("private-"));
});

test("a killed cache leader loses its active slot, but its RPM reservation survives", async (t) => {
  shared(t);
  process.env.RB_CONFIG_RPM = "2";
  const worker = spawn(process.execPath, ["--input-type=module", "-e", child + `
    await schedule(input, async () => {
      console.log("started");
      await delay(8000);
    });
  `], { timeout: 10_000 });
  t.after(() => { worker.kill(); });
  const [started] = await once(worker.stdout, "data");
  assert.equal(started.toString().trim(), "started");
  const input = { ...request("private-host"), model: "private-model", cacheGroup: "private-group" };
  let runs = 0;
  const next = schedule(input, async () => ++runs);
  await schedule(request("unrelated"), async () => {});
  assert.equal(runs, 0);
  const exited = once(worker, "exit");
  worker.kill("SIGKILL");
  await exited;
  assert.equal(await next, 1);
  const blocked = schedule({ ...input, signal: AbortSignal.timeout(100) }, async () => ++runs);
  await assert.rejects(blocked, { name: "TimeoutError" });
  assert.equal(runs, 1);
});

test("a busy writer does not block cancellation or hold the lock after rollback", async (t) => {
  const dir = shared(t);
  const input = request("writer");
  await schedule(input, async () => {});
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "scheduler-v1.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    await assert.rejects(schedule({ ...input, signal: AbortSignal.timeout(60) }, async () => assert.fail()),
      { name: "TimeoutError" });
  } finally {
    db.close();
  }
  assert.equal(await schedule(input, async () => "ok"), "ok");
});
