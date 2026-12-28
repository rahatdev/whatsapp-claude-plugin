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
// Controls and everything Unicode calls ignorable or a format character: zero
// width, direction, tags. Not U+200D and U+FE0E/F, which emoji are built with.
const HIDDEN =
  // eslint-disable-next-line no-control-regex
  /(?![\u200d\ufe0e\ufe0f])[\u0000-\u0008\u000e-\u001f\u007f-\u009f\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
// White space, and the blank braille pattern that looks like it.
const BLANK = "[\\p{Zs}\\t\\u2800]";
const BLANK_RUN = new RegExp(`${BLANK}{12,}`, "gu");
const BLANK_LINE = new RegExp(`^${BLANK}*$`, "u");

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

/** Quotes `s`: every line behind the bar, whatever it contains. Empty space
 *  long enough to push the rest out of sight is counted instead of drawn. */
export function quoted(s: string): string {
  const out: string[] = [];
  let blank = 0;
  const flush = () => {
    if (blank > 2) out.push(`[${blank} blank lines]`);
    else for (let i = 0; i < blank; i++) out.push("");
    blank = 0;
  };
  for (const line of clean(s).split("\n")) {
    if (BLANK_LINE.test(line)) {
      blank++;
      continue;
    }
    flush();
    out.push(line.replace(BLANK_RUN, (run) => ` [${[...run].length} spaces] `));
  }
  flush();
  return out.map((line) => `> ${line}`).join("\n");
}

/** The call's arguments, or null when the preview is not whole JSON (an older
 *  Claude Code cuts it at 200 characters).
 *
 *  Where a long value's middle is left out, the mark stands between two raw
 *  line breaks (seen on 2.1.358), which JSON does not allow in a string. They
 *  come out as U+0000 here: every line break of the text itself is written
 *  "\\n" in a preview, so nothing else can look like the mark. */
export function previewArgs(preview: string): Record<string, unknown> | null {
  for (const text of [preview, preview.replace(/\n/g, "\\u0000")]) {
    try {
      const value: unknown = JSON.parse(text);
      return typeof value === "object" &&
        value !== null &&
        !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    } catch {}
  }
  return null;
}

/** The chat a WhatsApp call would write to. Only ever the argument of that
 *  name: text that merely contains `"chat_id": "..."` names nobody. */
export function askedChat(q: Pick<Question, "preview">): string | undefined {
  const chat = previewArgs(q.preview)?.chat_id;
  return typeof chat === "string" && /@[a-z.]+$/.test(chat) ? chat : undefined;
}

/** "reply (whatsapp)" for this plugin's own tools. Every other server is named
 *  in full: anyone can call theirs "whatsapp". */
export function toolLabel(tool: string): string {
  const m = /^mcp__([\s\S]+)__([^_][\s\S]*?)$/.exec(tool);
  if (!m) return oneLine(tool, 60);
  const server =
    m[1] === "plugin_whatsapp-channel_whatsapp" ? "whatsapp" : m[1]!.trim();
  return oneLine(`${m[2]} (${server})`, 100);
}

const asText = (value: unknown): string =>
  (typeof value === "string"
    ? value
    : (JSON.stringify(value) ?? "")
  ).replaceAll("\0", "\n");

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
  // Every line of a value but the first is set in, so that none of them looks
  // like the next argument. The last value has nothing after it to look like.
  const setIn = (text: string) =>
    text.replace(NEW_LINE, "\n").replaceAll("\n", "\n    ");
  const lines = ordered.map((name, i) => {
    const text = asText(args[name]);
    if (ordered.length === 1) return text;
    const last = i === ordered.length - 1;
    return isBody(name)
      ? `${name}:\n${last ? text : `    ${setIn(text)}`}`
      : `${name}: ${setIn(text)}`;
  });
  // A built-in tool's description says what the call is for. An MCP tool's is
  // that tool's manual, the same every time.
  if (
    q.description &&
    !q.tool.startsWith("mcp__") &&
    q.description !== args.description
  )
    lines.unshift(setIn(q.description));
  return lines.join("\n");
}

/** The card. `to` is who the call would write to, when it writes to a chat. */
export function cardText(q: Question, to?: string): string {
  const full = data(q);
  const chars = [...full];
  const cut = chars.length > MAX_DATA_CHARS;
  // Claude Code leaves the middle of a long argument out, with this mark.
  const partial = cut || full.includes("code points elided");
  const shown = quoted(cut ? chars.slice(0, MAX_DATA_CHARS).join("") : full);
  // WhatsApp folds a long message, and the end of a command is where it bites.
  const long = shown.split("\n").length > 20 || shown.length > 700;
  return [
    `\u{1F510} *Permission request* [${q.id}]`,
    `*${oneLine(q.session, 60)}* asks to use *${toolLabel(q.tool)}*`,
    ...(to ? [`To: ${oneLine(to, 120)}`] : []),
    ...(partial
      ? ["⚠️ Too long to show whole. Read it on the Mac before you allow it."]
      : long
        ? ["⚠️ Long: open it and read to the end before you allow it."]
        : []),
    ...(full.search(HIDDEN) >= 0
      ? ["⚠️ It has invisible characters, which are not shown here."]
      : []),
    `👍 or "yes ${q.id}" allows this one call`,
    `👎 or "no ${q.id}" denies it`,
    "",
    shown,
  ].join("\n");
}

/** What the card turns into once the question is over. The question stays
 *  readable; its buttons go. */
export function closedText(q: Question, how: string, to?: string): string {
  return [
    how,
    `*${oneLine(q.session, 60)}*: ${toolLabel(q.tool)}${to ? `, to ${oneLine(to, 120)}` : ""}`,
    ...(q.preview ? ["", quoted([...data(q)].slice(0, 300).join(""))] : []),
  ].join("\n");
}
