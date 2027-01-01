// Completion is per independent job. A valid empty findings array alone says
// nothing about whether that reviewer finished all of its assigned work.
import { SubmissionProblem } from "../../../src/agent.ts";
import { KINDS, countLines, normalizeCandidates, parseVerdicts, type Candidate, type NormalizeContext } from "../../../src/findings.ts";
import { ModelError } from "../../../src/llm.ts";

export type Completion = "completed_clean" | "completed_with_findings" | "failed" | SubmissionProblem["completion"];

/** One fresh conversation may recover a missing submission or a timed-out job.
 * The transport already handles provider retries, cooldowns and fallback. */
export function recoverable(error: unknown): boolean {
  return error instanceof SubmissionProblem || (error instanceof ModelError && error.status === 408);
}

/** Cache just the line counts, shared across copies, tasks and corrections. */
export function evidenceLines(diff: string, headFile: NormalizeContext["headFile"]) {
  const counts = new Map<string, Promise<number>>([["diff", Promise.resolve(countLines(diff))]]);
  return (path: string) => {
    let count = counts.get(path);
    if (!count) {
      count = headFile(path).then((file) => file === null ? 0 : countLines(file));
      counts.set(path, count);
    }
    return count;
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

/** Retain usable findings even if that round left steps open or its answer was cut off.
 * Only a complete, validated checklist closes the job. Never accept a repaired path
 * or clamped line as proof that a malformed finding was checked. */
export function reviewProgress(steps: number, context: NormalizeContext, lines: ReturnType<typeof evidenceLines>) {
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  let missing = 0;
  const progress = {
    candidates, submitted: 0, checked: [] as unknown[],
    async checkSubmission(value: Record<string, unknown>, truncated: boolean) {
      const findings = Array.isArray(value.findings) ? value.findings : [];
      progress.submitted += findings.length;
      progress.checked = Array.isArray(value.checked) ? value.checked : [];
      let invalid = 0;
      const previous = candidates.length;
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
      // An empty correction cannot silently retract malformed proposals.
      missing = Math.max(invalid, missing - (candidates.length - previous));
      if (truncated) throw new SubmissionProblem("truncated", "Output cut off. Submit a complete, shorter answer.");
      if (!Array.isArray(value.findings) || missing) {
        throw new SubmissionProblem("invalid_submission", "Resubmit findings as an array. Correct malformed findings with all required fields and real file and line ranges at head.");
      }
      if (value.unresolved !== undefined && (!Array.isArray(value.unresolved) || !value.unresolved.every(text))) {
        throw new SubmissionProblem("invalid_submission", "List unresolved questions in an array of nonempty strings.");
      }
      if (Array.isArray(value.unresolved) && value.unresolved.length) {
        throw new SubmissionProblem("incomplete", "Findings saved. Read the missing code, resolve the open questions, then submit new findings and the full updated checklist.");
      }
      const observations = new Set<string>();
      for (const entry of progress.checked) {
        if (!text(entry) || entry.length > 300) break;
        const match = /^(.+?):([1-9]\d*)\s+(.+)$/.exec(entry.trim());
        if (!match || Number(match[2]) > await lines(match[1]!)) break;
        const observation = match[3]!.trim().toLowerCase().replace(/\s+/g, " ");
        if (!/\p{L}.* \S/u.test(observation) || /^(?:no issues?|looks good|all ok|not applicable|step \d+)[.!]?$/.test(observation)) break;
        observations.add(observation);
      }
      if (observations.size !== steps || progress.checked.length !== steps) {
        throw new SubmissionProblem("incomplete", `Findings saved. Investigate unexamined steps. Submit only new findings and exactly ${steps} distinct checked entries in order, each "path:line concrete observation" with a real line at head or diff:LINE.`);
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
