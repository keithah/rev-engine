// Experimental, per-review state. Never cache a final review or a verifier's vote
// as authorization to publish. Only the original independent job can resume.
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, posix, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Chunk, Mention } from "../experiments/prototypes/swarm/chunks.ts";
import type { SwarmSettings } from "../experiments/prototypes/swarm/review.ts";
import type { Config } from "./config.ts";
import type { EvidenceIndex } from "./evidence.ts";
import type { Candidate } from "./findings.ts";
import type { PriorDecisions } from "./prior.ts";
import type { ProjectRule, PullRequestInfo } from "./prompts.ts";

const run = promisify(execFile);
const VERSION = 1;
const MAX_STATE = 8_000_000;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function requireSafe(condition: unknown): asserts condition {
  if (!condition) throw new Error("unsafe or incomplete incremental inputs");
}

/** Reject symlinks before creating even the first new directory. Only the
 * configured user has access to the directory, its key and the snapshot. */
async function privateStore(repo: string, dir: string) {
  requireSafe(isAbsolute(dir) && dir === resolve(dir) && dir !== repo && !dir.startsWith(repo + sep));
  let path = "";
  let privateAncestor = false;
  for (const part of dir.split(sep).filter(Boolean)) {
    path += sep + part;
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = await lstat(path);
    requireSafe(info.isDirectory() && (info.uid === process.getuid?.() || info.uid === 0));
    // Under an owner-only cache, a default-umask child can be group
    // writable without granting access through the private ancestor.
    requireSafe(privateAncestor || !(info.mode & 0o022) || (info.mode & 0o1000));
    const ownerOnly = info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700;
    privateAncestor ||= ownerOnly;
    if (path === dir) requireSafe(ownerOnly);
  }
  requireSafe(path === dir && await realpath(dir) === dir);
  async function read(name: string, limit: number) {
    const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!file) return null;
    try {
      const stat = await file.stat();
      requireSafe(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size <= limit);
      return await file.readFile();
    } finally {
      await file.close();
    }
  }
  const directory = await lstat(dir);
  const name = "review-v1.json";
  const stored = await read(name, MAX_STATE);
  let key = await read(".key", 32);
  if (!key) {
    key = randomBytes(32);
    await writeFile(join(dir, ".key"), key, { mode: 0o600, flag: "wx" });
  }
  requireSafe(key.length === 32);
  const sign = (value: unknown) => createHmac("sha256", key).update(JSON.stringify(value)).digest("hex");
  function load(): State | null {
    if (!stored) return null;
    try {
      const { state, mac } = JSON.parse(stored.toString("utf8"));
      if (sign(state) !== mac || state.version !== VERSION || !Array.isArray(state.jobs)
        || !state.coverage?.planned || state.coverage.completed !== state.coverage.planned) return null;
      return state;
    } catch {
      return null;
    }
  }
  async function save(state: State) {
    const data = JSON.stringify({ state, mac: sign(state) });
    requireSafe(Buffer.byteLength(data) <= MAX_STATE);
    const current = await lstat(dir);
    requireSafe(current.isDirectory() && current.dev === directory.dev && current.ino === directory.ino
      && current.uid === directory.uid && !(current.mode & 0o077) && await realpath(dir) === dir);
    const tmp = join(dir, randomBytes(16).toString("hex") + ".tmp");
    try {
      await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
      await rename(tmp, join(dir, name));
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }
  return { load, save, sign };
}

interface FileInfo {
  path: string;
  hash: string;
  mode: string;
}

const code = /\.(?:m?js|m?ts)$/;
const metadata = /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig(?:\.\w+)?\.json|\.gitignore|LICENSE(?:\.\w+)?|[^/]+\.md)$/i;

/** Only recognize standalone, explicit ESM imports/re-exports. Leave any
 * ambiguous syntax in the text so it disables cross-tree reuse. */
function dependenciesOf(source: string) {
  const imports: string[] = [];
  const body = source.split("\n").filter((line) => {
    const parts = /^(?:import|export) (?:[\w*,{} ]+ from )?(["'])([.\w@:/-]+)\1;?$/.exec(line.trim());
    if (!parts) return true;
    imports.push(parts[2]!);
    return false;
  }).join("\n");
  if (/\b(?:import|from|require|module|eval|Function|declare|globalThis|global|window|document|process|fetch|URL|Worker|Reflect|__proto__|prototype|constructor|setPrototypeOf|defineProperty|defineProperties|Bun|Deno|localStorage)\b|\\u|<reference|@ts-ignore|\.\.\//.test(body)) return null;
  return imports;
}

/** Independent packages are eligible only when every source and test has a
 * known owner and every import resolves. Connect both directions: the whole
 * transitive component, including callers, callees and tests, changes together.
 * Metadata, configuration, file layout and import edges are global inputs. */
function dependencies(files: FileInfo[], imports: Map<string, string[] | null>, packages: Set<string>) {
  const tree = digest(files);
  const fallback = { tree, global: tree, component: (_path: string) => tree };
  if (packages.size < 2) return fallback;
  const graph = new Map([...packages].map((dir) => [dir, new Set<string>()]));
  const owners = new Map<string, string>();
  const globals: unknown[] = [];
  for (const file of files) {
    const { path, mode } = file;
    if (!code.test(path)) {
      if (!metadata.test(path)) return fallback;
      globals.push(file);
      continue;
    }
    let dir = posix.dirname(path);
    while (dir !== "." && !packages.has(dir)) dir = posix.dirname(dir);
    if (dir === "." || !imports.get(path) || /\.d\.ts$/.test(path)) return fallback;
    owners.set(path, dir);
    const config = /(?:^|[./_-])(?:config|setup|scripts?|build|tools?)[./_-]/i.test(path);
    globals.push([path, mode, imports.get(path), config ? file.hash : null]);
  }
  for (const [path, owner] of owners) {
    for (const specifier of imports.get(path)!) {
      if (["node:test", "node:assert", "node:assert/strict"].includes(specifier)) continue;
      if (!/^\.{1,2}\//.test(specifier)) return fallback;
      const target = owners.get(posix.join(posix.dirname(path), specifier));
      if (!target) return fallback;
      graph.get(owner)!.add(target);
      graph.get(target)!.add(owner);
    }
  }
  const components = new Map<string, string>();
  const byOwner = new Map<string, FileInfo[]>();
  for (const file of files) {
    const owner = owners.get(file.path);
    if (owner) {
      if (!byOwner.has(owner)) byOwner.set(owner, []);
      byOwner.get(owner)!.push(file);
    }
  }
  for (const dir of graph.keys()) {
    if (components.has(dir)) continue;
    const group = new Set([dir]);
    for (const name of group) for (const other of graph.get(name)!) group.add(other);
    const fingerprint = digest([...group].sort().map((name) => byOwner.get(name)));
    for (const name of group) components.set(name, fingerprint);
  }
  return { tree, global: digest(globals), component: (path: string) => components.get(owners.get(path) ?? "") ?? tree };
}

/** Read the actual working tree. git status alone can miss ignored files,
 * skip-worktree paths and changes behind filters. Never invoke those filters. */
async function snapshot({ repoDir, base, head }: Config) {
  requireSafe([base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha)));
  const git = async (...args: string[]) => (await run("git", ["-c", "safe.directory=*", "-C", repoDir, ...args], {
    timeout: 5_000, maxBuffer: 4_000_000, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  })).stdout;
  const [checkout, ancestry, tree, index, replacements] = await Promise.all([
    git("rev-parse", "HEAD"), git("merge-base", "--all", base, head), git("ls-tree", "-rz", head),
    git("ls-files", "--stage", "-z"), git("replace", "-l"),
  ]);
  const mergeBase = ancestry.trim();
  requireSafe(checkout.trim() === head && /^[a-f0-9]{40}$/.test(mergeBase) && !replacements);
  requireSafe(tree.replace(/(\d+) blob ([a-f0-9]{40})\t/g, "$1 $2 0\t") === index);
  const expected = new Map<string, string>();
  for (const entry of tree.split("\0").filter(Boolean)) {
    const row = /^(100(?:644|755)) blob ([a-f0-9]{40})\t([\w./@+-]+)$/.exec(entry);
    requireSafe(row);
    expected.set(row[3]!, row[1]! + ":" + row[2]!);
  }
  requireSafe(expected.size > 0 && expected.size <= 10_000);
  const files: FileInfo[] = [];
  const imports = new Map<string, string[] | null>();
  const packages = new Set<string>();
  let remaining = 64_000_000;
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(join(repoDir, dir), { withFileTypes: true });
    for (const entry of entries) {
      if (!dir && entry.name === ".git") continue;
      const path = dir + entry.name;
      if (entry.isDirectory()) {
        requireSafe(path.length <= 4096);
        await visit(path + "/");
        continue;
      }
      requireSafe(entry.isFile() && expected.has(path));
      const file = await open(join(repoDir, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        requireSafe(stat.isFile() && stat.size <= remaining);
        remaining -= stat.size;
        const data = await file.readFile();
        const mode = stat.mode & 0o100 ? "100755" : "100644";
        const oid = createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
        requireSafe(expected.get(path) === mode + ":" + oid);
        files.push({ path, mode, hash: createHash("sha256").update(data).digest("hex") });
        if (code.test(path)) imports.set(path, data.length <= 1_000_000 ? dependenciesOf(data.toString("utf8")) : null);
        if (path.endsWith("/package.json") && JSON.parse(data.toString("utf8")).type === "module") {
          packages.add(posix.dirname(path));
        }
      } finally {
        await file.close();
      }
    }
  };
  await visit("");
  requireSafe(files.length === expected.size);
  files.sort((a, b) => a.path < b.path ? -1 : 1);
  return { files, mergeBase, ...dependencies(files, imports, packages) };
}

interface Job {
  caller: string;
  prompt: string;
  chunk: string;
  dependencies: string;
  checked: unknown[];
  findings: Candidate[];
}

type Search = "mentions" | "definitions";
type Locations = Array<[string, Array<Pick<Mention, "path" | "line">>]>;

interface Result {
  coverage: { planned: number; completed: number };
  checks: Array<{ caller: string; checked: string }>;
  proposals: Candidate[];
  dispositions: unknown[];
}

interface State extends Result {
  version: number;
  repository: string;
  base: string;
  head: string;
  mergeBase: string;
  diff: string;
  tree: string;
  files: FileInfo[];
  chunks: Array<[string, string]>;
  engine: string;
  prompts: string;
  instructions: string;
  model: string;
  configuration: string;
  prior: Array<{ finding: string; decision: string }>;
  scope: string;
  searches: Partial<Record<Search, { key: string; locations: Locations }>>;
  jobs: Job[];
}

const swarm = "../experiments/prototypes/swarm/";
async function version(names: string[]) {
  return digest(await Promise.all(names.map((name) => readFile(new URL(name + ".ts", import.meta.url), "utf8"))));
}

interface Input {
  shared: string;
  pr: PullRequestInfo;
  rules: ProjectRule[];
  prior: PriorDecisions | null;
  diff: string;
  chunks: Chunk[];
}

export async function openIncremental(config: Config, settings: SwarmSettings, input: Input, log: (message: string) => void) {
  if (process.env.RB_CONFIG_INCREMENTAL !== "on" || (process.env.RB_CONFIG_FULL_REVIEW || "off") !== "off") return null;
  const dir = process.env.RB_STATE_DIR;
  if (!dir || !settings.profile || settings.context !== "rich" || !settings.tasks.includes("together")
    || new Set(settings.tasks).size !== settings.tasks.length || config.engine !== "api"
    || config.verify === "off" || settings.votes < 2 || !input.chunks.length) {
    log("incremental: full review, requires private state, rich checked coverage, integration and independent verification");
    return null;
  }
  try {
    const store = await privateStore(await realpath(config.repoDir), dir);
    const [snapshotBefore, engine, prompts] = await Promise.all([
      snapshot(config),
      version(["incremental", "agent", "tools", "config", "llm", "main", "review", "evidence", "findings", "prior",
        ...["review", "completion", "chunks", "context", "merge"].map((file) => swarm + file)]),
      version(["prompts", swarm + "prompts", swarm + "tasks"]),
    ]);
    const { mergeBase, files, tree, global, component } = snapshotBefore;
    const { nwo, base, head, prNumber } = config;
    const repository = digest([nwo, prNumber]);
    const instructions = digest(input.rules);
    const model = digest([config.models, config.verifierModel]);
    // A keyed fingerprint also isolates credentials and private endpoint extras.
    // Runtime filenames differ between invocations and carry no review settings.
    const options = Object.entries(config).filter(([name]) => !name.endsWith("Path") && !["head", "repoDir", "attempt"].includes(name));
    const configuration = store.sign([options, settings, process.env.REV_ENGINE_API_FALLBACKS]);
    const scope = digest([engine, prompts, repository, base, mergeBase, configuration, input.shared, input.pr, input.prior, global]);
    const diff = digest(input.diff);
    const previous = store.load();
    const last = previous?.scope === scope && (previous.tree !== tree || previous.diff === diff) ? previous : null;
    const stats = { prepared: 0, reused: 0, saved: false };
    const chunks = new Map(input.chunks.map((piece) => [piece.id, digest(piece)]));
    const paths = new Map(files.map((file) => [file.path, file.hash]));
    const jobs: Job[] = [];
    const searches: State["searches"] = {};
    let complete = true;

    // Reuse only search locations. Re-read text from the current checkout,
    // never from the snapshot. All grep results depend on the whole tree.
    async function prepare(kind: Search, names: string[], read: (path: string) => Promise<string | null>,
      search: (incomplete: () => void) => Promise<Map<string, Mention[]>>) {
      const key = digest([tree, names, kind]);
      const cached = last?.searches?.[kind];
      if (cached?.key === key) {
        try {
          const result = new Map<string, Mention[]>();
          const sources = new Map<string, string[]>();
          for (const [name, hits] of cached.locations) {
            const entries: Mention[] = [];
            for (const { path, line } of hits) {
              requireSafe(paths.has(path) && Number.isSafeInteger(line) && line > 0);
              if (!sources.has(path)) {
                const text = await read(path);
                requireSafe(text !== null);
                sources.set(path, text.split("\n"));
              }
              const text = sources.get(path)![line - 1]?.trim();
              requireSafe(text !== undefined);
              entries.push({ path, line, text: kind === "mentions" ? text.slice(0, 200) : text });
            }
            result.set(name, entries);
          }
          requireSafe(digest([...result.keys()]) === digest(names));
          searches[kind] = cached;
          stats.prepared++;
          return result;
        } catch {
          // An unusable index is a miss. Rebuild before starting any reviewer.
        }
      }
      const found = await search(() => { complete = false; });
      searches[kind] = { key, locations: [...found].map(([name, hits]) => [name, hits.map(({ path, line }) => ({ path, line }))]) };
      return found;
    }

    function fingerprint(piece: Chunk, evidence: EvidenceIndex | undefined, checked: unknown[], findings: Candidate[]) {
      if (!evidence || piece.units.some(({ path, hunks }) => hunks.some(({ start, end }) =>
        !evidence.hasHeadLine(path, start) || !evidence.hasHeadLine(path, end)))) return null;
      const dependencies = new Set(evidence.paths());
      for (const observation of checked) {
        if (typeof observation !== "string") return null;
        const [, path, line] = /^(.+?):([1-9]\d*)\s/.exec(observation.trim()) ?? [];
        // A reference into the full diff can shift with any edit.
        if (!path || path === "diff" || !evidence.hasHeadLine(path, Number(line))) return null;
        dependencies.add(path);
      }
      for (const candidate of findings) {
        if (!candidate?.file) return null;
        dependencies.add(candidate.file);
      }
      if (![...dependencies].every((path) => paths.has(path))) return null;
      return digest([...dependencies].sort().map((path) => [path, paths.get(path), component(path)]));
    }

    function resume(piece: Chunk, caller: string, prompt: string, evidence: EvidenceIndex | undefined) {
      if (!complete) return null;
      const job = last?.jobs.find((item) => item?.caller === caller);
      if (!job || job.prompt !== prompt || job.chunk !== chunks.get(piece.id)
        || !Array.isArray(job.checked) || !Array.isArray(job.findings)
        || job.dependencies !== fingerprint(piece, evidence, job.checked, job.findings)) return null;
      return job;
    }

    function remember(piece: Chunk, caller: string, prompt: string, evidence: EvidenceIndex | undefined, checked: unknown[], findings: Candidate[]) {
      const dependencies = fingerprint(piece, evidence, checked, findings);
      if (dependencies) jobs.push({ caller, chunk: chunks.get(piece.id)!, prompt, checked, findings, dependencies });
    }

    async function save(result: Result) {
      if (result.coverage.completed !== result.coverage.planned) return;
      const after = await snapshot(config).catch(() => null);
      if (after?.tree !== tree || after.mergeBase !== mergeBase || await readFile(config.diffPath, "utf8").catch(() => null) !== input.diff) {
        if (stats.reused || stats.prepared) throw new Error("incremental: checkout changed during review, rerun on a stable checkout");
        return;
      }
      if (!complete) return;
      const prior = input.prior?.entries.map((entry) => ({ finding: digest(entry), decision: entry.decision })) ?? [];
      try {
        await store.save({
          ...result, version: VERSION, scope, repository, base, head, mergeBase, tree, files, diff, configuration,
          chunks: [...chunks], engine, prompts, instructions, model, prior, searches, jobs,
        });
        stats.saved = true;
      } catch {
        log("incremental: could not save private state");
      }
    }
    return { prepare, resume, remember, save, stats };
  } catch {
    log("incremental: full review, private state or complete git snapshot unavailable");
    return null;
  }
}
