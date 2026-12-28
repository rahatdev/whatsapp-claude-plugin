// Whether the question a session asked has been answered, read from the
// session's own transcript.
//
// Claude Code does not tell a channel that a permission question was answered
// somewhere else: on the Mac, or by a hook. No hook runs either when it is
// dismissed there (seen on Claude Code 2.1.358). The transcript has it: the
// call is written before the question opens, and its result the moment it is
// answered, a refusal included. The format is not documented, so everything
// here may only ever say "answered" when it reads exactly that; what it cannot
// read or find leaves the question open.
//
// Text in, answers out; server.ts reads the files.

import { previewArgs } from "./permission-card";

export type Outcome = "allowed" | "denied" | "over";

type Call = {
  id: string;
  name: string;
  input: Record<string, unknown>;
};
type Result = { id: string; ts: number; outcome: Outcome };

/** The calls and results in a piece of a transcript, in order. */
export function readTranscript(text: string): {
  calls: Call[];
  results: Map<string, Result>;
} {
  const calls: Call[] = [];
  const results = new Map<string, Result>();
  for (const line of text.split("\n")) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"'))
      continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // the first line of a tail, or one still being written
    }
    // Only these two: other lines carry copies of what was sent to the API.
    if (entry?.type !== "assistant" && entry?.type !== "user") continue;
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (
        entry.type === "assistant" &&
        block?.type === "tool_use" &&
        typeof block.id === "string" &&
        typeof block.name === "string"
      )
        calls.push({
          id: block.id,
          name: block.name,
          input: block.input ?? {},
        });
      if (
        entry.type === "user" &&
        block?.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      )
        results.set(block.tool_use_id, {
          id: block.tool_use_id,
          ts: Date.parse(entry.timestamp) || 0,
          outcome: outcomeOf(block),
        });
    }
  }
  return { calls, results };
}

function outcomeOf(block: { is_error?: unknown; content?: unknown }): Outcome {
  if (block.is_error !== true) return "allowed";
  const text =
    typeof block.content === "string"
      ? block.content
      : JSON.stringify(block.content ?? "");
  // Any other error may be a call that ran and failed.
  return text.includes("The user doesn't want to proceed with this tool use")
    ? "denied"
    : "over";
}

// Claude Code folds white space, neutralizes odd characters, masks secrets and
// leaves out the middle of long values, so only letters and digits are
// compared, and only of values shown whole.
const letters = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, "");
const CHANGED = /code points elided|\[REDACTED\]|\(value unserializable\)|…/;

/** Whether `input` is the call a request's preview shows. An unreadable
 *  preview matches nothing. */
export function sameCall(
  preview: string,
  input: Record<string, unknown>,
): boolean {
  const shown = previewArgs(preview);
  if (!shown) return false;
  const names = Object.keys(shown);
  if (Object.keys(input).some((name) => !names.includes(name))) return false;
  return names.every((name) => {
    if (!(name in input)) return false;
    const a = shown[name];
    const b = input[name];
    if (typeof a !== "string" || typeof b !== "string") return true;
    if (CHANGED.test(a)) return true;
    return letters(a) === letters(b);
  });
}

/** The call a request is about: the newest one that fits and has no result yet
 *  (an older one was cut off with its session, and will never have one), else
 *  one answered since the request came (a hook is that quick).
 *  `taken` holds the calls other open questions are about. */
export function findCall(
  text: string,
  request: { tool: string; preview: string; at: number },
  taken: ReadonlySet<string>,
): { id: string; outcome?: Outcome } | null {
  const { calls, results } = readTranscript(text);
  const fits = calls.filter(
    (c) =>
      c.name === request.tool &&
      !taken.has(c.id) &&
      sameCall(request.preview, c.input),
  );
  const open = fits.findLast((c) => !results.has(c.id));
  if (open) return { id: open.id };
  // A second of slack: the answer can be stamped before the question was read.
  const just = fits.findLast((c) => results.get(c.id)!.ts >= request.at - 1000);
  return just ? { id: just.id, outcome: results.get(just.id)!.outcome } : null;
}

// Claude's own questions. Claude Code never passes these on to a channel, and
// they hold the session all the same.
const OWN_QUESTIONS = ["AskUserQuestion", "ExitPlanMode"];

/** The question of Claude's own that the session stands still on, in words, or
 *  null. Only the very last thing said counts: a session that went on after an
 *  unanswered one (it was stopped, then resumed) is not waiting on it. */
export function openOwnQuestion(text: string): string | null {
  let last: any;
  for (const line of text.split("\n")) {
    if (!line.includes('"assistant"') && !line.includes('"user"')) continue;
    try {
      const entry = JSON.parse(line);
      if (entry?.type === "assistant" || entry?.type === "user") last = entry;
    } catch {}
  }
  if (last?.type !== "assistant" || !Array.isArray(last.message?.content))
    return null;
  const call = last.message.content.find(
    (b: any) => b?.type === "tool_use" && OWN_QUESTIONS.includes(b.name),
  );
  if (!call) return null;
  if (call.name === "ExitPlanMode") return "Is this plan good to go?";
  const asked = Array.isArray(call.input?.questions)
    ? call.input.questions
        .map((q: any) => q?.question)
        .filter((q: unknown) => typeof q === "string")
    : [];
  return asked.join("\n") || "A question with choices";
}
