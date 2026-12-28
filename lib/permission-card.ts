// The text of a permission card: the question a session asks, as the owner
// reads it on the phone.
//
// Everything a model, a contact or a web page may have written is DATA here.
// It must not be able to pass for the card's own header, id or buttons, so:
//  - the card's own lines come first, above any of it, and never depend on it;
//  - every line of it starts with "> ", which WhatsApp draws as a quote with a
//    bar down the side, so a wrapped line stays inside the bar too;
//  - every character that starts a new line is treated as one, and the ones
//    that hide or reorder text are removed.
//
// Pure functions, so the rules are tested without a server.

/** What a question is about, as the session that asks it passes it on. */
export type Question = {
  id: string;
  /** Which session asks, as the owner knows it. */
  session: string;
  tool: string;
  description: string;
  /** Claude Code's rendering of the call's arguments, one string. */
  preview: string;
};

/** The most data one card carries. WhatsApp folds a long message behind "Read
 *  more" on its own; this only stops a card from being endless. */
const MAX_DATA_CHARS = 6000;

const NEW_LINE = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;
// Controls, soft hyphen, zero-width and direction characters, tag characters.
// U+200D stays: emoji are built with it.
const HIDDEN =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;

function clean(s: string): string {
  return (
    s
      .replace(NEW_LINE, "\n")
      .replace(HIDDEN, "")
      // A code fence that opens in one quoted line and closes in another would
      // take the bar away from the lines between. Looks the same, does nothing.
      .replace(/`(?=`)/g, "`\u200b")
  );
}

/** One line of the card's own that has to name something: no line break, no
 *  bold, strike or code, and short. */
export function oneLine(s: string, max = 80): string {
  const flat = clean(s)
    .replace(/[\s\u200b]+/g, " ")
    .replace(/[*~`]/g, "")
    .trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat;
}

/** Quotes `s`: every line behind the bar, whatever it contains. */
export function quoted(s: string): string {
  return clean(s)
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/** The call's arguments, or null when the preview is not whole JSON (an older
 *  Claude Code cuts it at 200 characters). */
export function previewArgs(preview: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(preview);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The chat a WhatsApp call would write to. Only ever the argument of that
 *  name: text that merely contains `"chat_id": "..."` names nobody. */
export function askedChat(q: Pick<Question, "preview">): string | undefined {
  const chat = previewArgs(q.preview)?.chat_id;
  return typeof chat === "string" && /@[a-z.]+$/.test(chat) ? chat : undefined;
}

/** "reply (whatsapp)" for mcp__plugin_whatsapp-channel_whatsapp__reply; any
 *  other name as it is. */
export function toolLabel(tool: string): string {
  const m = /^mcp__([\s\S]+)__([^_][\s\S]*?)$/.exec(tool);
  if (!m) return oneLine(tool, 60);
  const server = m[1]!.replace(/^plugin_.*_/s, "").trim();
  return oneLine(`${m[2]} (${server})`, 60);
}

const asText = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");

/** The arguments as text to quote. Free text goes last and under its own
 *  heading, so nothing written in it can pass for another argument. */
function data(q: Question): string {
  const args = previewArgs(q.preview);
  if (!args) return q.preview;
  const names = Object.keys(args).filter(
    (name) => !(name === "chat_id" && askedChat(q)),
  );
  const isBody = (name: string) => /^(text|body|content|message)$/.test(name);
  const ordered = [
    ...names.filter((name) => !isBody(name)),
    ...names.filter(isBody),
  ];
  const lines = ordered.map((name) =>
    ordered.length === 1
      ? asText(args[name])
      : isBody(name)
        ? `${name}:\n${asText(args[name])}`
        : `${name}: ${asText(args[name])}`,
  );
  // A built-in tool's description says what the call is for. An MCP tool's is
  // that tool's manual, the same every time.
  if (
    q.description &&
    !q.tool.startsWith("mcp__") &&
    q.description !== args.description
  )
    lines.unshift(q.description);
  return lines.join("\n");
}

/** The card. `to` is who the call would write to, when it writes to a chat. */
export function cardText(q: Question, to?: string): string {
  const full = data(q);
  const chars = [...full];
  const cut = chars.length > MAX_DATA_CHARS;
  // Claude Code leaves the middle of a long argument out, with this mark.
  const partial = cut || full.includes("code points elided");
  return [
    `\u{1F510} *Permission request* [${q.id}]`,
    `*${oneLine(q.session, 60)}* asks to use *${toolLabel(q.tool)}*`,
    ...(to ? [`To: ${oneLine(to, 120)}`] : []),
    ...(partial
      ? ["⚠️ Too long to show whole. Read it on the Mac before you allow it."]
      : []),
    `👍 or "yes ${q.id}" allows this one call`,
    `👎 or "no ${q.id}" denies it`,
    "",
    quoted(cut ? chars.slice(0, MAX_DATA_CHARS).join("") : full),
  ].join("\n");
}

/** What the card turns into once the question is over. The question stays
 *  readable; its buttons go. */
export function closedText(q: Question, how: string, to?: string): string {
  return [
    how,
    `*${oneLine(q.session, 60)}*: ${toolLabel(q.tool)}${to ? `, to ${oneLine(to, 120)}` : ""}`,
    "",
    quoted([...data(q)].slice(0, 300).join("")),
  ].join("\n");
}
