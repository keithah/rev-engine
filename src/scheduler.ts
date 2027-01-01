// Admission control for individual HTTP attempts. The transport owns the deadline,
// retries and the actual call. This module never sees a prompt or a response.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join, resolve } from "node:path";

interface Request {
  provider: string;
  model: string;
  caller: string;
  cacheGroup?: string;
  tokens: number;
  signal: AbortSignal;
  /** Report cooldowns to the caller so it can wait, fail or try another provider. */
  reroute?: boolean;
}

/** Only throw before dispatch. The scheduler refunds any provisional reservation. */
export class SkippedAttempt extends Error {}

export class ProviderCooling extends SkippedAttempt {
  readonly status = 429;
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("Provider is cooling down");
    this.retryAfterMs = retryAfterMs;
  }
}

interface Limits {
  concurrency: number;
  rpm: number;
  tpm: number;
}

interface Ticket extends Limits {
  id: string;
  pid: number;
  endpoint: string;
  group: string;
  queued: number;
  priority: number;
  tokens: number;
  global: number;
}

interface State {
  queue: Ticket[];
  active: Ticket[];
  starts: Array<{ id?: string; endpoint: string; pid: number; at: number; tokens: number }>;
  warm: Record<string, number>;
  pressure: Record<string, { until: number; concurrency: number }>;
}

const MINUTE = 60_000;
const UNLIMITED = Number.MAX_SAFE_INTEGER;

function empty(): State {
  return { queue: [], active: [], starts: [], warm: {}, pressure: {} };
}

function limit(name: string): number {
  const raw = process.env[name];
  if (raw === undefined) return UNLIMITED;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(+raw) || +raw < 1) throw new Error(`${name} must be a positive integer`);
  return +raw;
}

function overrides(endpoint: string): Partial<Limits> {
  const raw = process.env.RB_CONFIG_PROVIDER_LIMITS;
  if (raw === undefined) return {};
  try {
    const map = JSON.parse(raw);
    if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error();
    for (const [origin, limits] of Object.entries(map)) {
      const url = new URL(origin);
      if (!["https:", "http:"].includes(url.protocol) || url.origin !== origin) throw new Error();
      if (!limits || typeof limits !== "object" || Array.isArray(limits)) throw new Error();
      for (const [key, value] of Object.entries(limits)) {
        if (!["concurrency", "rpm", "tpm"].includes(key) || !Number.isSafeInteger(value) || value < 1) throw new Error();
      }
    }
    return map[endpoint] ?? {};
  } catch {
    // A parser error may include part of the configuration.
    throw new Error("RB_CONFIG_PROVIDER_LIMITS must map HTTP origins to positive integer concurrency, rpm or tpm limits");
  }
}

function digest(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function ticket(input: Request): Ticket | null {
  const cache = process.env.RB_CONFIG_CACHE_AWARE ?? "off";
  if (cache !== "on" && cache !== "off") throw new Error("RB_CONFIG_CACHE_AWARE must be on or off");
  const global = limit("RB_CONFIG_SWARM_CONCURRENCY");
  const limits = {
    concurrency: limit("RB_CONFIG_PROVIDER_CONCURRENCY"),
    rpm: limit("RB_CONFIG_RPM"),
    tpm: limit("RB_CONFIG_TPM"),
    ...overrides(input.provider),
  };
  if (!process.env.RB_SCHEDULER_DIR && cache === "off" && global === UNLIMITED &&
      limits.concurrency === UNLIMITED && limits.rpm === UNLIMITED && limits.tpm === UNLIMITED) return null;
  if (!Number.isSafeInteger(input.tokens) || input.tokens < 0 || input.tokens > limits.tpm) {
    throw new Error("Request token reservation is invalid or exceeds the provider's TPM limit");
  }
  return {
    ...limits, global, tokens: input.tokens, id: randomUUID(), pid: process.pid, queued: Date.now(),
    endpoint: digest(input.provider),
    group: cache === "on" && input.cacheGroup ? digest(input.provider, input.model, input.cacheGroup) : "",
    priority: /^(verifier|merge|recheck)\b/.test(input.caller) ? 2 : input.caller.startsWith("global/") ? 1 : 0,
  };
}

function prune(state: State, now: number): void {
  const alive = new Map([[process.pid, true]]);
  function live(job: Ticket): boolean {
    if (!alive.has(job.pid)) {
      try {
        process.kill(job.pid, 0);
        alive.set(job.pid, true);
      } catch (error) {
        alive.set(job.pid, (error as NodeJS.ErrnoException).code !== "ESRCH");
      }
    }
    return alive.get(job.pid)!;
  }
  state.queue = state.queue.filter(live);
  state.active = state.active.filter(live);
  // A killed worker may already have sent the request. Keep its rate reservation.
  state.starts = state.starts.filter((entry) => entry.at > now - MINUTE);
  for (const [key, at] of Object.entries(state.warm)) if (at <= now - MINUTE) delete state.warm[key];
  for (const [key, entry] of Object.entries(state.pressure)) if (entry.until <= now - MINUTE) delete state.pressure[key];
}

/** Choose among eligible attempts, so a cooling endpoint cannot block another one. */
function next(state: State, now: number): Ticket | undefined {
  if (!state.queue.length) return;
  let global = UNLIMITED;
  const remaining = new Map<string, Limits>();
  for (const job of [...state.active, ...state.queue]) {
    global = Math.min(global, job.global);
    const budget = remaining.get(job.endpoint);
    remaining.set(job.endpoint, {
      concurrency: Math.min(budget?.concurrency ?? UNLIMITED, job.concurrency, state.pressure[job.endpoint]?.concurrency ?? UNLIMITED),
      rpm: Math.min(budget?.rpm ?? UNLIMITED, job.rpm),
      tpm: Math.min(budget?.tpm ?? UNLIMITED, job.tpm),
    });
  }
  if (state.active.length >= global) return;
  const busy = new Set<string>();
  for (const job of state.active) {
    remaining.get(job.endpoint)!.concurrency--;
    if (job.group) busy.add(job.group);
  }
  const last = new Map<number, number>();
  for (const [index, entry] of state.starts.entries()) {
    const budget = remaining.get(entry.endpoint);
    if (budget) {
      budget.rpm--;
      budget.tpm -= entry.tokens;
    }
    last.set(entry.pid, index);
  }
  let winner: Ticket | undefined;
  let turn = Infinity, rank = Infinity;
  for (const job of state.queue) {
    const budget = remaining.get(job.endpoint)!;
    if (budget.concurrency < 1 || budget.rpm < 1 || budget.tpm < job.tokens) continue;
    if ((state.pressure[job.endpoint]?.until ?? 0) > now) continue;
    const warm = Boolean(state.warm[job.group]);
    if (!warm && busy.has(job.group)) continue;
    // Rotate between processes. Within each process bound priority boosts in
    // milliseconds so even a continuous stream of urgent work cannot starve a seat.
    const previous = last.get(job.pid) ?? -1;
    const score = job.queued - job.priority * 1_000 - (warm ? 500 : 0);
    if (previous < turn || (previous === turn && score < rank)) {
      winner = job;
      turn = previous;
      rank = score;
    }
  }
  return winner;
}

interface Outcome {
  job: Ticket;
  ok: boolean;
  skipped?: boolean;
  status?: number;
  retryAfterMs?: number;
}

function finish(state: State, outcome: Outcome, now: number): void {
  const { job, ok, status, retryAfterMs } = outcome;
  const pressure = state.pressure[job.endpoint];
  if (outcome.skipped) {
    // The local circuit may have opened after the request entered the queue.
    state.starts = state.starts.filter((entry) => entry.id !== job.id);
  } else if (ok) {
    if (job.group) state.warm[job.group] = now;
    if (pressure && pressure.until <= now) pressure.concurrency++;
  } else if (status === 429 || status === 503 || (retryAfterMs && retryAfterMs > 0)) {
    const active = state.active.filter((other) => other.endpoint === job.endpoint).length;
    const delay = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : 1_000;
    state.pressure[job.endpoint] = {
      until: Math.max(now + delay, pressure?.until ?? 0),
      concurrency: Math.max(1, Math.floor(Math.min(active, pressure?.concurrency ?? active) / 2)),
    };
  }
  state.active = state.active.filter((other) => other.id !== job.id);
}

function privateFile(dir: string): string {
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const directory = lstatSync(dir);
  const privateMode = (mode: number, uid: number) => !process.getuid || (uid === process.getuid() && !(mode & 0o077));
  if (!directory.isDirectory() || !privateMode(directory.mode, directory.uid)) {
    throw new Error("RB_SCHEDULER_DIR must be a private directory owned by the current user (0700)");
  }
  const file = join(dir, "scheduler-v1.sqlite");
  const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !privateMode(stat.mode, stat.uid)) {
      throw new Error("The scheduler requires a private state file (0600)");
    }
  } finally {
    closeSync(fd);
  }
  return file;
}

// SQLite supplies a local, crash-recoverable lock. No file or transaction stays
// open across an await. Load the built-in only for cross-process scheduling.
function shared(file: string, change: (state: State) => void): void {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite")!;
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS scheduler (id INTEGER PRIMARY KEY, data TEXT)");
    const data = db.prepare("SELECT data FROM scheduler WHERE id = 1").get()?.data;
    const state = typeof data === "string" ? JSON.parse(data) : empty();
    change(state);
    const updated = JSON.stringify(state);
    if (updated !== data) db.prepare("INSERT OR REPLACE INTO scheduler VALUES (1, ?)").run(updated);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

interface Done<T = void> {
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

interface Waiting extends Done<boolean> {
  reroute: boolean;
  job: Ticket;
  signal: AbortSignal;
}

// Batch all local arrivals and departures into a single transaction per poll,
// even when a large swarm has dozens of callers waiting for the same provider.
class Queue {
  file?: string;
  memory = empty();
  waiting = new Map<string, Waiting>();
  finished: (Outcome & Done)[] = [];
  timer?: NodeJS.Timeout;

  constructor(dir: string) {
    if (dir) this.file = privateFile(dir);
  }

  enter(job: Ticket, signal: AbortSignal, reroute = false): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        reject(signal.reason);
        this.wake();
      };
      signal.addEventListener("abort", abort, { once: true });
      this.waiting.set(job.id, {
        job, signal, reroute,
        resolve: (afterSuccess) => {
          signal.removeEventListener("abort", abort);
          // Let the completed chat cancel its queued hedge before dispatch.
          // The signal check in schedule refunds a cancelled reservation.
          if (afterSuccess) setImmediate(resolve);
          else resolve();
        },
        reject: (error) => { signal.removeEventListener("abort", abort); reject(error); },
      });
      this.wake();
    });
  }

  leave(outcome: Outcome): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.finished.push({ ...outcome, resolve, reject });
      this.wake();
    });
  }

  wake = () => {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 0);
  };

  flush(): void {
    const admitted: Waiting[] = [];
    const removed = new Map<string, unknown>();
    const change = (state: State) => {
      const now = Date.now();
      prune(state, now);
      for (const outcome of this.finished) finish(state, outcome, now);
      const queued = new Set(state.queue.map((job) => job.id));
      for (const { job, signal, reroute } of this.waiting.values()) {
        const delay = (state.pressure[job.endpoint]?.until ?? 0) - now;
        if (signal.aborted) removed.set(job.id, signal.reason);
        else if (reroute && delay > 0) removed.set(job.id, new ProviderCooling(delay));
        else if (!queued.has(job.id)) state.queue.push(job);
      }
      state.queue = state.queue.filter((job) => !removed.has(job.id));
      for (;;) {
        const job = next(state, now);
        if (!job) break;
        const waiter = this.waiting.get(job.id);
        if (!waiter) break; // Another process owns the next turn.
        admitted.push(waiter);
        state.queue.splice(state.queue.indexOf(job), 1);
        state.active.push(job);
        state.starts.push({ id: job.id, endpoint: job.endpoint, pid: job.pid, at: now, tokens: job.tokens });
      }
    };
    try {
      if (this.file) shared(this.file, change);
      else change(this.memory);
    } catch (error) {
      // SQLITE_BUSY. Back off outside the transaction without blocking the event loop.
      if ((error as { errcode?: number }).errcode === 5) {
        this.timer = setTimeout(() => this.flush(), 10 + Math.random() * 20);
        // A locked database must not keep a cancelled review process alive.
        if (!this.finished.length && [...this.waiting.values()].every((item) => item.signal.aborted)) this.timer.unref();
        return;
      }
      for (const item of [...this.waiting.values(), ...this.finished]) item.reject(error);
      this.waiting.clear();
      this.finished = [];
      return;
    }
    const afterSuccess = this.finished.some((item) => item.ok);
    for (const item of this.finished) item.resolve();
    this.finished = [];
    for (const [id, error] of removed) {
      this.waiting.get(id)!.reject(error);
      this.waiting.delete(id);
    }
    for (const { job, resolve } of admitted) {
      this.waiting.delete(job.id);
      resolve(afterSuccess);
    }
    if (this.waiting.size) this.timer = setTimeout(() => this.flush(), this.file ? 50 : 100);
  }
}

const queues = new Map<string, Queue>();

export async function schedule<T>(input: Request, run: () => Promise<T>): Promise<T> {
  input.signal.throwIfAborted();
  const job = ticket(input);
  if (!job) return run();
  const dir = process.env.RB_SCHEDULER_DIR ? resolve(process.env.RB_SCHEDULER_DIR) : "";
  let queue = queues.get(dir);
  if (!queue) {
    queue = new Queue(dir);
    queues.set(dir, queue);
  }
  await queue.enter(job, input.signal, input.reroute);
  const outcome: Outcome = { job, ok: false, skipped: true };
  try {
    input.signal.throwIfAborted();
    outcome.skipped = false;
    const value = await run();
    outcome.ok = true;
    return value;
  } catch (error) {
    const failure = error as { status?: number; retryAfterMs?: number } | null;
    outcome.skipped ||= error instanceof SkippedAttempt;
    outcome.status = failure?.status;
    outcome.retryAfterMs = failure?.retryAfterMs;
    throw error;
  } finally {
    await queue.leave(outcome);
  }
}
