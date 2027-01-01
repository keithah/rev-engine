// Source selected for one prompt. Never infer coverage by parsing a contributor's text.
type Revision = "head" | "base";
type Source = Revision | "diff";

interface Identity {
  nwo: string;
  base: string;
  head: string;
}

interface FileEvidence {
  revision: Revision;
  path: string;
  lines: Map<number, Set<string>>;
  mentions: Map<number, Set<string>>;
  origins: Array<{ first: number; last: number; reason: string }>;
}

export function evidenceEnabled(): boolean {
  return ["balanced", "economy", "maximum-quality"].includes(process.env.RB_CONFIG_PROFILE?.trim() ?? "");
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function addLine(lines: Map<number, Set<string>>, line: number, text: string): void {
  const variants = lines.get(line) ?? new Set<string>();
  variants.add(text);
  lines.set(line, variants);
}

/** Select windows under the original budgets, then union them, independent of read order. */
export class EvidenceIndex {
  private readonly identity: Identity;
  private readonly files = new Map<string, FileEvidence>();

  constructor({ nwo, head, base }: Identity) {
    this.identity = { nwo, head, base };
  }

  private key(source: Source, path: string): string {
    const { nwo, head, base } = this.identity;
    return JSON.stringify([nwo, source, source === "diff" ? [base, head] : this.identity[source], path]);
  }

  private file(revision: Revision, path: string): FileEvidence {
    const key = this.key(revision, path);
    let file = this.files.get(key);
    if (!file) {
      file = { revision, path, lines: new Map(), mentions: new Map(), origins: [] };
      this.files.set(key, file);
    }
    return file;
  }

  add(revision: Revision, path: string, text: string, first: number, last: number, reason: string): void {
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    first = Math.max(1, first);
    last = Math.min(last, lines.length);
    if (last < first) return;
    const file = this.file(revision, path);
    file.origins.push({ first, last, reason });
    for (let i = first; i <= last; i++) addLine(file.lines, i, lines[i - 1]!);
  }

  /** grep excerpts can be trimmed or cut short. Never count them as complete file reads. */
  mention(path: string, line: number, text: string, name: string): void {
    const file = this.file("head", path);
    addLine(file.mentions, line, text);
    file.origins.push({ first: line, last: line, reason: `mention ${name}` });
  }

  /** Full, unambiguous source lines only. A clipped mention does not suffice. */
  hasHeadLine(path: string, line: number): boolean {
    return this.files.get(this.key("head", path))?.lines.get(line)?.size === 1;
  }

  /** Checklists may cite a search excerpt, even when a full read is still needed for reuse. */
  showsHeadLine(path: string, line: number): boolean {
    const file = this.files.get(this.key("head", path));
    return Boolean(file?.lines.has(line) || file?.mentions.has(line));
  }

  /** Include every source in the dependency check, even a single grep hit. */
  paths(): string[] {
    return [...new Set([...this.files.values()].map(({ path }) => path))];
  }

  render(): string {
    const parts: string[] = [];
    const files = [...this.files.values()].sort((a, b) => compare(b.revision, a.revision) || compare(a.path, b.path));
    for (const { revision, path, lines, origins, mentions } of files) {
      const labels = origins.toSorted((a, b) => a.first - b.first || a.last - b.last || compare(a.reason, b.reason))
        .map(({ first, last, reason }) => `${reason} ${first}${first === last ? "" : `-${last}`}`);
      const body: string[] = [];
      let previous = 0;
      for (const n of [...new Set([...lines.keys(), ...mentions.keys()])].sort((a, b) => a - b)) {
        if (previous && n > previous + 1) body.push("...");
        // A mutable checkout can give different text for the same location. Keep both.
        const full = [...lines.get(n) ?? []].sort();
        for (const line of full) body.push(`${n}: ${line}`);
        for (const excerpt of [...mentions.get(n) ?? []].sort()) {
          if (!full.some((line) => line.trim().startsWith(excerpt))) body.push(`${n}: [grep excerpt] ${excerpt}`);
        }
        previous = n;
      }
      const tag = revision === "head" ? "code" : "before";
      parts.push(`${revision} (${[...new Set(labels)].join(", ")})\n<${tag} path=${JSON.stringify(path)}>\n${body.join("\n")}\n</${tag}>`);
    }
    return parts.join("\n\n");
  }

  /** Start fresh on every independent conversation, including retries and verifier votes. */
  conversation(): ConversationEvidence {
    const reads = new Map<string, Map<number, string>>();
    // Search results are excerpts. They may replace an identical search hit, never a file read.
    const searches = new Map<string, Map<number, string>>();
    const known = (key: string, n: number): string | undefined => {
      const prior = reads.get(key)?.get(n);
      if (prior !== undefined) return prior;
      const lines = this.files.get(key)?.lines.get(n);
      if (lines?.size === 1) return lines.values().next().value;
      return undefined;
    };
    return {
      slice: (source, path, first, content, clipped) => {
        if (!content) return content;
        const key = this.key(source, path);
        const seen = reads.get(key) ?? new Map<number, string>();
        reads.set(key, seen);
        const rows = content.split("\n");
        const result: string[] = [];
        let start = 0;
        const flush = (end: number): void => {
          if (!start) return;
          result.push(`[already shown: ${source}${path ? ` ${JSON.stringify(path)}` : ""} lines ${start}-${end}]`);
          start = 0;
        };
        for (const [i, row] of rows.entries()) {
          const n = first + i;
          // We produced the number prefix in numberedSlice. A byte limit may split the last row.
          const complete = !clipped || i < rows.length - 1;
          const text = row.slice(`${n}: `.length);
          if (complete && known(key, n) === text) {
            start ||= n;
          } else {
            flush(n - 1);
            result.push(row);
            if (complete) seen.set(n, text);
          }
        }
        flush(first + rows.length - 1);
        const compact = result.join("\n");
        return compact.length < content.length ? compact : content;
      },
      search: ({ path, line, text }) => {
        const key = this.key("head", path);
        const prior = known(key, line);
        const ref = "[head excerpt already shown]";
        const hits = searches.get(key) ?? new Map<number, string>();
        if (text.length > ref.length && (prior?.trim().slice(0, 300) === text || hits.get(line) === text)) return ref;
        hits.set(line, text);
        searches.set(key, hits);
        return text;
      },
    };
  }
}

export interface ConversationEvidence {
  slice(source: Source, path: string, first: number, content: string, clipped: boolean): string;
  search(hit: { path: string; line: number; text: string }): string;
}
