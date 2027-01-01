// The tool loop: a model inspects the pull request with read tools, then
// hands back its result by calling a submit tool.
//
// Using a tool for the final answer works with any model that can call tools,
// and the arguments are checked as JSON before the loop accepts them.
import { MIN_FALLBACK_MS, claudeCodeSettings, runClaudeCode } from "./claude-code.ts";
import { EvidenceIndex, evidenceEnabled } from "./evidence.ts";
import { ModelError, retryable, type Chat, type ChatMessage } from "./llm.ts";
import { readTools, type ToolDefinition, type Workspace } from "./tools.ts";

/**
 * Time kept back at the end for the model to write its submission. Ordinary
 * turns may not run into it, so one slow call cannot use up the whole deadline.
 */
export const WRAP_UP_MS = 100_000;
/** Conversation size, in characters, past which the model is told to submit. Bounds the cost of every later turn. */
export const MAX_CONTEXT_CHARS = 800_000;

/**
 * Requests to look again after the first submission, one per round, and how to join
 * the submissions. message(1) answers the first submission; null ends the review.
 */
export interface SecondLook {
  message: (round: number) => string | null;
  combine: (submissions: Array<Record<string, unknown>>) => Record<string, unknown>;
}

/** A recoverable problem with a model answer. Only our own feedback is sent back to the model. */
export class SubmissionProblem extends Error {
  readonly completion: "incomplete" | "invalid_submission" | "truncated";
  constructor(completion: SubmissionProblem["completion"], feedback: string) {
    super(feedback);
    this.completion = completion;
  }
}

export interface AgentOptions {
  chat: Chat;
  model: string;
  system: string;
  prompt: string;
  workspace: Workspace;
  /** Complete source windows actually included in this prompt, before any tool reads. */
  evidence?: EvidenceIndex | undefined;
  submit: ToolDefinition;
  /** Require a complete answer. Throw SubmissionProblem to ask for a correction in this conversation. */
  checkSubmission?: (value: Record<string, unknown>, truncated: boolean) => Promise<void>;
  /** Epoch milliseconds by which the submission must be in. */
  deadline: number;
  maxTurns: number;
  /** When set, each submission is answered with the next request, and the model submits again. */
  secondLook?: SecondLook;
  /** Names this run in the usage totals and the log, such as "s1" or "verifier". */
  caller?: string;
  /** Reasoning effort for this run, in place of the engine's. */
  effort?: string;
  /** Cuts off one model call sooner than the client's default, so a stalled call is retried sooner. */
  attemptTimeoutMs?: number;
  /** Time kept back for the submission, when a short deadline needs less than WRAP_UP_MS. */
  wrapUpMs?: number;
  log: (message: string) => void;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Some models answer in prose with a JSON block instead of calling the submit tool. */
function objectFromText(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fenced?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)];
  for (const candidate of candidates) {
    const value = candidate ? parseObject(candidate) : null;
    if (value) return value;
  }
  return null;
}

/**
 * The complete entries of a submission whose JSON was cut off, usually by the
 * output limit or the deadline: {"findings":[{...},{...},{"file":"a  gives the
 * first two. Null when no entry is complete.
 */
export function completeEntries(text: string): Record<string, unknown> | null {
  // A checked submission may put its checklist before its findings.
  const list = /"(findings)"\s*:\s*\[/.exec(text) ?? /"([A-Za-z_]\w*)"\s*:\s*\[/.exec(text);
  if (!list) return null;
  const entries: unknown[] = [];
  let at = list.index + list[0].length;
  for (;;) {
    while (at < text.length && /[\s,]/.test(text[at]!)) at += 1;
    if (text[at] !== "{") break;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let index = at; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (char === "\\") index += 1;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}" && (depth -= 1) === 0) { end = index; break; }
    }
    const entry = end < 0 ? null : parseObject(text.slice(at, end + 1));
    if (!entry) break;
    entries.push(entry);
    at = end + 1;
  }
  return entries.length ? { [list[1]!]: entries } : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A short label for a tool call in the log, such as "read_file src/pool.ts". */
export function label(name: string, rawArguments: string): string {
  const args = parseObject(rawArguments);
  const target = typeof args?.path === "string" ? args.path : typeof args?.query === "string" ? JSON.stringify(args.query) : "";
  return `${name} ${target}`.trim().slice(0, 80);
}

/** What the model has handed in so far: whole submissions, and the complete entries of one that was cut off. */
interface Held {
  submissions: Array<Record<string, unknown>>;
  partial: Record<string, unknown> | null;
  awaitingSecondLook: boolean;
}

export async function runAgent(options: AgentOptions): Promise<Record<string, unknown>> {
  const claudeCode = claudeCodeSettings(options.chat);
  if (claudeCode) {
    try {
      return await runClaudeCode(options, claudeCode);
    } catch (error) {
      // A pass claude could not finish starts over on the fallback endpoint, in the time and turns that are left.
      // It needs room for at least its wrap-up, and two turns: one to look and one to submit.
      const turnsUsed = Number((error as { turnsUsed?: unknown }).turnsUsed) || 0;
      const maxTurns = options.maxTurns - turnsUsed;
      const room = Math.max(options.wrapUpMs ?? WRAP_UP_MS, MIN_FALLBACK_MS);
      if (!claudeCode.fallback || options.deadline - Date.now() < room || maxTurns < 2) throw error;
      const { chat, model } = claudeCode.fallback;
      options.log(`${options.caller ?? options.model}: claude failed (${error instanceof Error ? error.message : String(error)}); falling back to ${model} with ${maxTurns} turn(s) left`);
      // The effort is one of claude's levels, so the fallback is not given it.
      const { effort: _effort, ...rest } = options;
      return runAgent({ ...rest, chat, model, maxTurns });
    }
  }
  // What was handed in is kept, so a failure later on still returns that work.
  const held: Held = { submissions: [], partial: null, awaitingSecondLook: false };
  try {
    return await loop(options, held);
  } catch (error) {
    // Checked coverage survives a provider failure only while waiting for the
    // first reply to an optional follow-up. Any new work requires validation.
    if (options.checkSubmission && !(held.awaitingSecondLook && retryable(error))) throw error;
    if (held.submissions.length && options.secondLook) {
      options.log(`${options.caller ?? options.model}: second look failed, keeping the submissions so far: ${describe(error)}`);
      return options.secondLook.combine(held.partial ? [...held.submissions, held.partial] : held.submissions);
    }
    if (!held.partial) throw error;
    options.log(`${options.caller ?? options.model}: failed after a cut-off submission, keeping its complete entries: ${describe(error)}`);
    return held.partial;
  }
}

async function loop(options: AgentOptions, held: Held): Promise<Record<string, unknown>> {
  const { chat, model, workspace, submit, deadline, maxTurns, secondLook, log } = options;
  // Several runs can share one model, so the log names the caller when there is one.
  const who = options.caller ?? model;
  const wrapUpMs = options.wrapUpMs ?? WRAP_UP_MS;
  const started = Date.now();
  const submitName = submit.function.name;
  const tools = [...readTools, submit];
  const index = options.evidence ?? (evidenceEnabled()
    ? new EvidenceIndex({ nwo: workspace.repoDir, base: workspace.base, head: process.env.RB_HEAD ?? "working-tree" })
    : undefined);
  const evidence = index?.conversation();
  const messages: ChatMessage[] = [
    { role: "system", content: options.system },
    { role: "user", content: options.prompt },
  ];
  let wrappingUp = false;
  let forcedChoiceWorks = true;
  let corrections = 0;
  let contextChars = options.system.length + options.prompt.length;
  const push = (message: ChatMessage): void => {
    messages.push(message);
    contextChars += (message.content?.length ?? 0) + (message.tool_calls ?? []).reduce((sum, call) => sum + call.function.arguments.length, 0);
  };
  const wrapUp = (): void => {
    wrappingUp = true;
    push({ role: "user", content: `Stop investigating. Call ${submitName} now with what you have established so far.` });
  };

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SubmissionProblem("incomplete", `${model} ran out of time before submitting`);
    if (!wrappingUp && (turn === maxTurns || remaining <= wrapUpMs || contextChars > MAX_CONTEXT_CHARS)) wrapUp();

    // An ordinary turn must leave the wrap-up window untouched; the wrap-up turn gets all that is left.
    const request = {
      model, messages, tools, timeoutMs: wrappingUp ? remaining : remaining - wrapUpMs,
      ...(options.caller ? { caller: options.caller } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.attemptTimeoutMs ? { attemptTimeoutMs: options.attemptTimeoutMs } : {}),
    };
    let reply: ChatMessage;
    try {
      reply = await chat(wrappingUp && forcedChoiceWorks ? { ...request, forceTool: submitName } : request);
    } catch (error) {
      const rejected = error instanceof ModelError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
      if (wrappingUp && forcedChoiceWorks && rejected && (!options.checkSubmission || error.status === 400 || error.status === 422)) {
        // Not every provider accepts a forced tool choice. Ask again and let the model choose.
        forcedChoiceWorks = false;
        reply = await chat({ ...request, timeoutMs: deadline - Date.now() });
      } else if (!options.checkSubmission && !wrappingUp && !rejected && deadline - Date.now() > 10_000) {
        // A slow or failing call used up the investigation time. Ask for the submission instead of giving up.
        log(`${who}: turn ${turn} failed (${describe(error)}); asking for the submission`);
        wrapUp();
        continue;
      } else {
        throw error;
      }
    }
    held.awaitingSecondLook = false;
    push(reply);
    if (options.checkSubmission && Date.now() > deadline) throw new SubmissionProblem("incomplete", "Submission arrived after the deadline.");

    const calls = reply.tool_calls ?? [];
    const elapsed = Math.round((Date.now() - started) / 1000);
    log(`${who}: turn ${turn} at ${elapsed}s: ${calls.map((call) => label(call.function.name, call.function.arguments)).join(", ") || "text"}`);

    const submissions = calls.filter((call) => call.function.name === submitName);
    const submission = submissions[0];
    if (options.checkSubmission && (submission || !calls.length || reply.truncated)) {
      // A JSON fragment inside malformed text can look like an entire empty submission.
      // Check the whole reply, including answers sent as text and the final forced turn.
      let next: string | null;
      let accepted = false;
      try {
        if (calls.length > 1) {
          // Preserve every complete proposal as partial work. No parallel
          // submission can close coverage, even if it looks valid in isolation.
          for (const { function: { arguments: raw } } of submissions) {
            const partial = parseObject(raw) ?? completeEntries(raw);
            if (!partial) continue;
            try { await options.checkSubmission(partial, true); }
            catch (error) { if (!(error instanceof SubmissionProblem)) throw error; }
          }
          throw new SubmissionProblem("invalid_submission", `Call ${submitName} alone with a single valid JSON object.`);
        }
        const raw = submission?.function.arguments ?? reply.content ?? "";
        const value = parseObject(raw);
        const partial = value ? null : completeEntries(raw);
        const truncated = Boolean(reply.truncated || partial);
        if (value || partial) await options.checkSubmission((value ?? partial)!, truncated);
        if (truncated) throw new SubmissionProblem("truncated", "Output cut off. Submit a complete, shorter answer.");
        if (!value) throw new SubmissionProblem("invalid_submission", `Call ${submitName} alone with a single valid JSON object.`);
        held.submissions.push(value);
        accepted = true;
        next = secondLook && !wrappingUp && deadline - Date.now() > 2 * wrapUpMs ? secondLook.message(held.submissions.length) : null;
        if (!next) return secondLook && held.submissions.length > 1 ? secondLook.combine(held.submissions) : value;
      } catch (error) {
        if (!(error instanceof SubmissionProblem) || wrappingUp || deadline - Date.now() <= wrapUpMs || ++corrections > 2) throw error;
        next = error.message;
      }
      const content = JSON.stringify({ ok: accepted, next });
      if (calls.length) {
        for (const call of calls) push({ role: "tool", tool_call_id: call.id, content });
      } else {
        push({ role: "user", content });
      }
      held.awaitingSecondLook = accepted;
      continue;
    }
    if (submission) {
      const value = parseObject(submission.function.arguments);
      held.partial = value ? null : completeEntries(submission.function.arguments) ?? held.partial;
      if (!value && held.partial && wrappingUp) {
        // There is no time to ask again, and another cut-off answer would lose these too.
        log(`${who}: the submission was cut off; keeping its complete entries`);
        return held.submissions.length && secondLook ? secondLook.combine([...held.submissions, held.partial]) : held.partial;
      }
      if (value) held.submissions.push(value);
      const next = value && secondLook && !wrappingUp && deadline - Date.now() > 2 * wrapUpMs ? secondLook.message(held.submissions.length) : null;
      if (value && !next) return secondLook && held.submissions.length > 1 ? secondLook.combine(held.submissions) : value;
      // Every call needs a result before the next turn. An unparsable submission is usually output cut off mid-JSON.
      const content = value
        ? JSON.stringify({ ok: true, status: "received, not final yet", next })
        : JSON.stringify({ ok: false, error: `the ${submitName} arguments were not valid JSON; call it again with fewer or shorter entries` });
      for (const call of calls) push({ role: "tool", tool_call_id: call.id, content });
      continue;
    }

    if (!calls.length) {
      const value = reply.content ? objectFromText(reply.content) : null;
      if (value) return value;
      push({ role: "user", content: `Continue. When you are done, call ${submitName}; do not answer in plain text.` });
      continue;
    }

    for (const call of calls) {
      push({ role: "tool", tool_call_id: call.id, content: await workspace.call(call.function.name, call.function.arguments, evidence) });
    }
  }
  throw new SubmissionProblem("incomplete", `${model} did not submit within ${maxTurns} turns`);
}
