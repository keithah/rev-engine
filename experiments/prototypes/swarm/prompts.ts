// Prompts for the swarm's agents. Every agent gets the same system prompt and the same
// opening of its first message, so the provider can cache that prefix across the swarm;
// the task and the turn budget follow all of the shared code.
import { REVIEWER_SYSTEM, UNTRUSTED, VERIFIER_SYSTEM, submitReview, pullRequestSection, rulesSection, untrusted, changedFilesSection, diffSection, type ProjectRule, type PullRequestInfo } from "../../../src/prompts.ts";
import type { ChangedLines } from "../../../src/findings.ts";
import type { ToolDefinition } from "../../../src/tools.ts";
import type { SwarmTask } from "./tasks.ts";

/** The reporting rules of the full reviewer, without its advice on how many findings a review usually has. */
const WHAT_TO_REPORT = REVIEWER_SYSTEM.slice(REVIEWER_SYSTEM.indexOf("\nWhat to report\n"))
  .replace(" A thorough review of a change of a few hundred lines usually has ten or more findings spread across several lenses; a small clean change may have none.", "");

export const SWARM_SYSTEM = `You are one of several reviewers checking one pull request. Each reviewer has a narrow task, and together the tasks cover the whole change. Do your task thoroughly and leave the rest to the others, unless you come across something serious in passing.

${UNTRUSTED}

How to work

1. Read your task and its steps. Work through the steps in order, and do not skip one.
2. Start from the context you are given: the part of the change you are assigned, the file around it, and where its names are used. Use the read tools when a step needs more, for example to open a caller, a definition or a test. Request several tool calls in the same turn when you can.
3. Report only what you can support from code you read. A step that finds nothing is a fine outcome.
4. When you call submit_review, list in checked what you looked at for each step, in a few words each, so the review shows its coverage.
${WHAT_TO_REPORT}`;

/**
 * The full verifier's prompt, with one more rule. Cheap verifiers tend to reject a true finding
 * by stating, wrongly and with confidence, what an outside standard says.
 */
export const SWARM_VERIFIER_SYSTEM = VERIFIER_SYSTEM.replace(
  "\n\nWhen several findings rest on the same claim",
  " When you would reject a finding only because of what an outside specification or standard says, and nothing in the checkout shows it, mark the finding uncertain, not rejected.\n\nWhen several findings rest on the same claim",
);

/** The full reviewer's submit tool, with a list of what was checked beside the findings. */
export const submitSwarmReview: ToolDefinition = (() => {
  const parameters = structuredClone(submitReview.function.parameters) as {
    required: string[];
    properties: Record<string, unknown>;
  };
  parameters.properties.checked = {
    type: "array",
    items: { type: "string" },
    description: "What you checked for each step, one short entry per item, such as \"fetchUser called at src/api.ts:40 passes the id correctly\".",
  };
  parameters.required = [...parameters.required, "checked"];
  return { type: "function", function: { ...submitReview.function, parameters } };
})();

/** The same tool without the required list of what was checked, which lengthens the slowest turn of a fast review. */
export const submitFastReview: ToolDefinition = (() => {
  const parameters = structuredClone(submitSwarmReview.function.parameters) as { required: string[] };
  parameters.required = parameters.required.filter((name) => name !== "checked");
  return { type: "function", function: { ...submitSwarmReview.function, parameters } };
})();

/** Profiled runs require the same evidence on a fast turn as on a normal one. */
export const submitCheckedReview: ToolDefinition = (() => {
  const submit = structuredClone(submitSwarmReview);
  const properties = submit.function.parameters.properties as Record<string, unknown>;
  properties.checked = {
    type: "array", items: { type: "string", maxLength: 300 },
    description: 'One distinct "path:line observation" per step in order. Example: "src/api.ts:40 fetchUser receives the expected id".',
  };
  properties.unresolved = {
    type: "array", items: { type: "string" },
    description: "Only concrete work still blocking an assigned step. Return [] when complete. An entry requests further investigation.",
  };
  return submit;
})();

export function coverageInstructions(steps: number, fast = false): string {
  return `Complete all assigned steps before submitting. Batch any necessary reads now. Do not count on another turn after submission.
With every submission provide exactly ${steps} checked entries, one per numbered step across tasks in order. Use "path:line concrete observation" with a single checkout-relative head line you saw, or diff:LINE from read_diff for deleted code. Keep each entry distinct and under 300 characters. For an inapplicable step cite what shows why.
Use unresolved only for specific work still blocking a required step. Never claim an unfinished check is complete. After a check, describe limits of the evidence in checked and omit speculative findings. Return unresolved: [] when done, even if external behavior remains uncertain. Never put placeholders in unresolved.
Send one submit_review call alone.${fast ? ` Report at most ${FAST_FINDINGS} findings per submission, strongest first, with concise details.` : ""}`;
}

/** Added to each agent's task when the review must finish in about a minute. */
export function fastSection(seconds: number): string {
  return `This review must finish within ${seconds} seconds, and you may be stopped at any time. Most of what you need is in this message. Answer first: go through your steps against the code shown here, then make your first reply a call to submit_review with the problems you found. Do not read files before that first submission. Afterwards, while time remains, you may read files to check what the code shown left open and submit again. Report at most ${FAST_FINDINGS} findings in each submission, the ones you are surest of, and keep each detail to two or three sentences.`;
}

/** The most findings one agent of a fast review is asked for. */
export const FAST_FINDINGS = 6;

/** The opening every agent shares. */
export function sharedSection(pr: PullRequestInfo, changed: ChangedLines, rules: ProjectRule[]): string {
  return [rulesSection(rules), pullRequestSection(pr), changedFilesSection(changed)].join("\n\n");
}

const TASK_START = "Your review responsibilities";

/** Only the last marker is ours. Earlier occurrences may be in contributor content. */
export function reviewerPrefix(prompt: string): string {
  const marker = `\n\n${TASK_START}\n\n`;
  const at = prompt.lastIndexOf(marker);
  return at < 0 ? prompt : prompt.slice(0, at + marker.length);
}

export function taskSection(tasks: SwarmTask[], turns: number, fastSeconds = 0): string {
  const briefs = tasks.map((task) => `Task: ${task.name}. ${task.goal}\n${task.steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`);
  const budget = `Your budget is ${turns} turns. You will be told when it is time to submit.`;
  return [TASK_START, ...briefs, budget, ...(fastSeconds ? [fastSection(fastSeconds)] : [])].join("\n\n");
}

export function chunkPrompt(shared: string, tasks: SwarmTask[], turns: number, where: string, context: string, fastSeconds = 0): string {
  return [
    shared,
    `Other reviewers have the rest of the change. Report problems in your part and in the code it affects elsewhere, such as its callers. Your part is:\n${untrusted(where)}`,
    untrusted(context),
    taskSection(tasks, turns, fastSeconds),
  ].join("\n\n");
}

export function globalPrompt(shared: string, task: SwarmTask, turns: number, diff: string, fastSeconds = 0): string {
  return [shared, "Your task covers the whole change.", diffSection(diff), taskSection([task], turns, fastSeconds)].join("\n\n");
}

/** The code around each finding, so a verifier of a fast review can decide without reading files. */
export function snippetsSection(snippets: Array<{ id: string; file: string; first: number; last: number; text: string }>, evidence = ""): string {
  const parts = snippets.map((snippet) => `<code finding="${snippet.id}" path="${snippet.file}" lines="${snippet.first}-${snippet.last}">\n${snippet.text}\n</code>`);
  if (evidence) parts.push(evidence);
  return `There is no time to read files. Decide from the diff and the code around each finding below, after the change. When they are not enough to tell, mark the finding uncertain.\n\n${untrusted(parts.join("\n\n"))}`;
}
