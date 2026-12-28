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

// What Claude Code 2.1.358 changes in a preview: a run of white space and
// invisible characters becomes one space, a curly quote becomes "·", a secret
// "[REDACTED]", and a long value loses its middle to a mark with the number of
// characters gone. Everything else has to be the same to the letter:
// `rm -rf ./x` is not `rm -rf /x`. A change not known here makes two calls
// differ, and then the question just stays open.
const plain = (s: string): string[] => [
  ...s.replace(/[\s\p{Default_Ignorable_Code_Point}]+/gu, " ").trim(),
];
const GAP = /\0⋯ [\d,]+ code points elided ⋯\0|\[REDACTED\]/;
const asText = (v: unknown): string =>
  typeof v === "string" ? v : (JSON.stringify(v) ?? "");

const MAX_SEARCH = 20_000;

const at = (real: string[], shown: string[], from: number): boolean =>
  from >= 0 &&
  from + shown.length <= real.length &&
  shown.every((c, i) => c === "·" || c === real[from + i]);

function sameValue(shown: unknown, value: unknown): boolean {
  const real = plain(asText(value));
  const parts = asText(shown).split(GAP).map(plain);
  const first = parts[0]!;
  const last = parts.at(-1)!;
  if (parts.length === 1)
    return first.length === real.length && at(real, first, 0);
  // Looking for the parts between takes long in a huge value.
  if (parts.length > 2 && real.length > MAX_SEARCH) return false;
  // Shown in parts: each has to be there, in order, first and last in place.
  const end = real.length - last.length;
  if (!at(real, first, 0) || !at(real, last, end)) return false;
  let from = first.length;
  for (const part of parts.slice(1, -1)) {
    while (from + part.length <= end && !at(real, part, from)) from++;
    if (from + part.length > end) return false;
    from += part.length;
  }
  if (from > end) return false;
  // With one mark and nothing masked, as many are missing as it says. A space
  // or two at the cuts may be lost on the way.
  const gone = /^[^]*\0⋯ ([\d,]+) code/.exec(asText(shown))?.[1];
  return (
    parts.length > 2 ||
    gone === undefined ||
    Math.abs(end - from - Number(gone.replaceAll(",", ""))) <= 3
  );
}

/** Whether `input` is the call a request's preview shows. An unreadable
 *  preview matches nothing. */
export function sameCall(preview: string, input: unknown): boolean {
  const shown = previewArgs(preview);
  if (!shown || typeof input !== "object" || input === null) return false;
  const real = input as Record<string, unknown>;
  const names = Object.keys(shown);
  return (
    Object.keys(real).every((name) => names.includes(name)) &&
    names.every((name) => name in real && sameValue(shown[name], real[name]))
  );
}

/** The call a request is about: the one that fits and has no result yet, else
 *  the one answered as the request came in (a hook is that quick). "unclear"
 *  when more than one fits, because taking the wrong one would call an open
 *  question answered. `spent` holds the calls that are known to be something
 *  else's: another question's, or run before. */
export function findCall(
  text: string,
  request: { tool: string; preview: string; at: number },
  spent: ReadonlySet<string> = new Set(),
): { id: string; outcome?: Outcome } | "unclear" | null {
  const { calls, results } = readTranscript(text);
  const fits = calls.filter(
    (c) =>
      c.name === request.tool &&
      !spent.has(c.id) &&
      sameCall(request.preview, c.input),
  );
  const open = fits.filter((c) => !results.has(c.id));
  if (open.length > 1) return "unclear";
  if (open.length === 1) return { id: open[0]!.id };
  // A second of slack: the answer can be stamped before the question was read.
  const result = fits.length === 1 ? results.get(fits[0]!.id)! : null;
  return result && result.ts >= request.at - 1000
    ? { id: result.id, outcome: result.outcome }
    : null;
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
