// Completion is per independent job. A valid empty findings array alone says
// nothing about whether that reviewer finished all of its assigned work.
import { SubmissionProblem } from "../../../src/agent.ts";
import type { EvidenceIndex } from "../../../src/evidence.ts";
import { KINDS, countLines, normalizeCandidates, parseVerdicts, type Candidate, type NormalizeContext } from "../../../src/findings.ts";
import { ModelError } from "../../../src/llm.ts";
import { diffInPrompt } from "../../../src/prompts.ts";
import type { ReadRecord } from "../../../src/tools.ts";
import type { Chunk, FileDiff, HunkPositions } from "./chunks.ts";

export type Completion = "completed_clean" | "completed_with_findings" | "failed" | SubmissionProblem["completion"];

/** One fresh conversation may recover a missing submission or a timed-out job.
 * The transport already handles provider retries, cooldowns and fallback. */
export function recoverable(error: unknown): boolean {
  return error instanceof SubmissionProblem || (error instanceof ModelError && error.status === 408);
}

type Visible = (path: string, line: number, reads: ReadRecord[]) => Promise<boolean>;

function readAtHead(reads: ReadRecord[], path: string, line: number) {
  return reads.some((read) => {
    if (read.tool === "search") return read.hits?.some((hit) => hit.path === path && hit.line === line);
    return read.tool === "read_file" && read.path === path && read.lines && read.lines[0] <= line && line <= read.lines[1];
  });
}

/** Only the selected hunks and windows are shared. Tool results belong to one attempt. */
export function evidenceLines(diff: string, headFile: NormalizeContext["headFile"], files: FileDiff[], positions: HunkPositions) {
  const counts = new Map<string, Promise<number>>();
  const total = countLines(diff);
  const inline = diffInPrompt(diff);
  const byPath = new Map(files.map(({ path, hunks }) => [path, hunks]));
  function diffLine(path: string, line: number) {
    const hunk = byPath.get(path)?.find(({ start, end }) => start <= line && line <= end);
    return hunk && positions.get(hunk)?.head[line - hunk.start];
  }
  return ({ piece, evidence }: { piece?: Chunk; evidence?: EvidenceIndex | undefined }): Visible => {
    const ranges = piece?.units.flatMap(({ hunks }) => hunks.map((hunk) => positions.get(hunk)!));
    return async (path, line, reads) => {
      const inDiff = (n: number | undefined) => n !== undefined && n <= total && (
        (ranges ? ranges.some(({ first, last }) => first <= n && n <= last) : inline)
        || reads.some(({ tool, lines }) => tool === "read_diff" && lines && lines[0] <= n && n <= lines[1]));
      if (path === "diff") return inDiff(line);
      if (!evidence?.showsHeadLine(path, line) && !inDiff(diffLine(path, line)) && !readAtHead(reads, path, line)) return false;
      let count = counts.get(path);
      if (!count) {
        count = headFile(path).then((file) => file === null ? 0 : countLines(file));
        counts.set(path, count);
      }
      return line <= await count;
    };
  };
}

function text(value: unknown): value is string {
  return typeof value === "string" && Boolean(value.trim());
}

function validFinding(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return text(item.file) && text(item.title) && text(item.detail)
    && Number.isSafeInteger(item.start_line) && Number.isSafeInteger(item.end_line)
    && text(item.severity) && ["low", "medium", "high"].includes(item.severity)
    && KINDS.some((kind) => kind === item.kind)
    && typeof item.confidence === "number" && item.confidence >= 0 && item.confidence <= 1;
}

// Accept compact ranges and lists only when every cited line was visible.
// Bound the expansion before doing any reads, even for malformed model output.
async function checkEntry(entry: unknown, visible: Visible, reads: ReadRecord[], observations: Set<string>) {
  if (!text(entry) || entry.length > 300) return "use a string of at most 300 characters";
  const match = /^(.+?):([1-9]\d*(?:[-,][1-9]\d*)*)\s+(.+)$/.exec(entry.trim());
  if (!match) return 'start with "path:line observation"';
  const [, path, citation, detail] = match;
  const lines: number[] = [];
  for (const part of citation!.split(",")) {
    const [first, last = first] = part.split("-").map(Number);
    if (!first || !last || !Number.isSafeInteger(last) || first > last || last - first + lines.length >= 20) {
      return "cite a single precise line";
    }
    for (let line = first; line <= last; line++) lines.push(line);
  }
  for (const line of lines) {
    if (!await visible(path!, line, reads)) return `line ${line} not shown; read it or correct the citation`;
  }
  const observation = detail!.trim().toLowerCase().replace(/\s+/g, " ");
  if (!/\p{L}.* \S/u.test(observation) || /^(?:no issues?|looks good|all ok|not applicable|step \d+)[.!]?$/.test(observation)) {
    return "describe what the code shows";
  }
  if (observations.has(observation)) return "give a distinct observation";
  observations.add(observation);
}

/** Retain usable findings even if that round left steps open or its answer was cut off.
 * Only a complete, validated checklist closes the job. Never accept a repaired path
 * or clamped line as proof that a malformed finding was checked. */
export function reviewProgress(steps: number, context: NormalizeContext, visible: Visible) {
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  let missing = 0;
  const progress = {
    candidates, submitted: 0, checked: [] as unknown[],
    // Corrections in one conversation must account for its malformed findings.
    // A fresh review keeps the job's proposals, deduplication and totals.
    beginAttempt() {
      missing = 0;
      progress.checked = [];
    },
    async checkSubmission(value: Record<string, unknown>, truncated: boolean, reads: ReadRecord[] = []) {
      const findings = Array.isArray(value.findings) ? value.findings : [];
      progress.submitted += findings.length;
      progress.checked = Array.isArray(value.checked) ? value.checked : [];
      let invalid = 0;
      for (const item of findings) {
        const [candidate] = validFinding(item) ? await normalizeCandidates([item], context) : [];
        if (!candidate || candidate.file !== item.file || candidate.startLine !== item.start_line || candidate.endLine !== item.end_line) {
          invalid++;
          continue;
        }
        const key = JSON.stringify(candidate);
        if (!seen.has(key)) {
          seen.add(key);
          candidates.push({ ...candidate, id: `${context.seat}-${String(candidates.length + 1).padStart(2, "0")}` });
        }
      }
      // A correction can duplicate a saved proposal. Require a complete later
      // submission: parallel calls in the same reply arrive as partial work.
      const corrections = truncated ? 0 : findings.length - invalid;
      missing = Math.max(invalid, missing - corrections);
      if (truncated) throw new SubmissionProblem("truncated", "Output cut off. Submit a complete, shorter answer.");
      if (!Array.isArray(value.findings) || missing) {
        throw new SubmissionProblem("invalid_submission", "Resubmit findings as an array. Correct malformed findings with all required fields and real file and line ranges at head.");
      }
      if (value.unresolved !== undefined && (!Array.isArray(value.unresolved) || !value.unresolved.every(text))) {
        throw new SubmissionProblem("invalid_submission", "List unresolved questions in an array of nonempty strings.");
      }
      const issues: string[] = [];
      if (Array.isArray(value.unresolved) && value.unresolved.length) {
        issues.push("Investigate open questions blocking assigned steps. Record remaining uncertainty after investigation in checked. Use unresolved: [] only when finished.");
      }
      if (progress.checked.length !== steps) issues.push(`Received ${progress.checked.length} entries.`);
      const observations = new Set<string>();
      for (const [index, entry] of progress.checked.slice(0, steps).entries()) {
        const issue = await checkEntry(entry, visible, reads, observations);
        if (issue) issues.push(`Step ${index + 1}: ${issue}.`);
      }
      if (issues.length) {
        throw new SubmissionProblem("incomplete", `Findings saved. ${issues.join(" ")} Read missing evidence with read_file, search or read_diff. Submit only new findings and exactly ${steps} checked entries in order, each "path:line concrete observation".`);
      }
    },
  };
  return progress;
}

/** An explicit uncertain vote is a decision. A missing, repeated or invented id is not. */
export function checkBallot(group: Candidate[], priorCount: number) {
  const ids = new Set(group.map(({ id }) => id));
  return async (value: Record<string, unknown>, truncated: boolean) => {
    if (truncated) throw new SubmissionProblem("truncated", "Output cut off. Submit a complete, shorter ballot.");
    const votes = parseVerdicts(value.verdicts);
    const seen = new Set<string>();
    const valid = Array.isArray(value.verdicts) && value.verdicts.length === ids.size && votes.length === ids.size
      && value.verdicts.every((item) => {
        if (!ids.has(item.id) || seen.has(item.id) || !text(item.reason)) return false;
        seen.add(item.id);
        if (item.duplicate_of != null && (item.duplicate_of === item.id || !ids.has(item.duplicate_of))) return false;
        if (item.repeat_of == null) return true;
        const prior = text(item.repeat_of) && /^P([1-9]\d*)$/.exec(item.repeat_of);
        return prior && Number(prior[1]) <= priorCount && typeof item.exception_holds === "boolean";
      });
    if (!valid) throw new SubmissionProblem("invalid_submission", "Submit one verdict and reason for every finding id in this batch. Use only valid ids.");
  };
}
