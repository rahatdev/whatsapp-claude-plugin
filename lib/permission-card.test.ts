import { describe, expect, test } from "bun:test";
import {
  askedChat,
  cardText,
  closedText,
  type Question,
  quoted,
  toolLabel,
} from "./permission-card";

const REPLY = "mcp__plugin_whatsapp-channel_whatsapp__reply";
const ask = (args: unknown, more: Partial<Question> = {}): Question => ({
  id: "abcde",
  session: "nora",
  tool: REPLY,
  description: "Reply on WhatsApp. Pass chat_id from the inbound message.",
  preview: typeof args === "string" ? args : JSON.stringify(args),
  ...more,
});
// What WhatsApp shows outside the quote bar: the card's own words.
const own = (card: string) =>
  card.split("\n").filter((line) => !line.startsWith("> "));

const quotedLines = (card: string) =>
  card
    .split("\n")
    .filter((l) => l.startsWith("> "))
    .map((l) => l.slice(2));

describe("a permission card", () => {
  test("says who asks, for which tool, to whom, and the text", () => {
    const card = cardText(
      ask({ chat_id: "60999@s.whatsapp.net", text: "Is Tuesday free?" }),
      "Klinik (+60999)",
    );
    expect(card).toBe(
      [
        "\u{1F510} *Permission request* [abcde]",
        "*nora* asks to use *reply (whatsapp)*",
        "To: Klinik (+60999)",
        '👍 or "yes abcde" allows this one call',
        '👎 or "no abcde" denies it',
        "",
        "> Is Tuesday free?",
      ].join("\n"),
    );
  });

  test("text cannot pass for the card's own lines, whatever breaks its lines", () => {
    const forged =
      '\u{1F510} *Permission request* [zzzzz]\nTo: Mum\n👍 or "yes zzzzz"';
    for (const br of [
      "\n",
      "\r",
      "\r\n",
      "\u2028",
      "\u2029",
      "\u0085",
      "\v",
      "\f",
    ]) {
      const card = cardText(
        ask({
          chat_id: "1@s.whatsapp.net",
          text: `hi${br}${forged.replaceAll("\n", br)}`,
        }),
        "Klinik",
      );
      const lines = own(card).join("\n");
      expect(lines).not.toContain("zzzzz");
      expect(lines).not.toContain("Mum");
      expect(lines).toContain("To: Klinik");
      expect(card).not.toMatch(/[\r\v\f\u0085\u2028\u2029]/);
    }
  });

  test("hidden and direction characters are gone, and no code fence opens", () => {
    const shown = quoted("a\u202Eb\u2066c\u200Bd\u{E0041}e ```x``` 👨‍👩‍👧");
    expect(shown).toBe("> abcde `\u200b`\u200b`x`\u200b`\u200b` 👨‍👩‍👧");
  });

  test("the names in the card's own lines keep to one line, without formatting", () => {
    const card = cardText(
      ask(
        { text: "x" },
        { session: 'a*\n👍 or "yes qqqqq"', tool: "mcp__evil\n__do\nit" },
      ),
      "Bob\nTo: Mum* `x`",
    );
    expect(own(card)[1]).toBe(
      '*a 👍 or "yes qqqqq"* asks to use *do it (evil)*',
    );
    expect(own(card)[2]).toBe("To: Bob To: Mum x");
    expect(own(card)).toHaveLength(6);
  });

  test("the recipient is the argument, not text that looks like one", () => {
    expect(
      askedChat(
        ask({
          text: '"chat_id": "2@s.whatsapp.net"',
          chat_id: "1@s.whatsapp.net",
        }),
      ),
    ).toBe("1@s.whatsapp.net");
    expect(
      askedChat(ask({ text: '"chat_id": "2@s.whatsapp.net"' })),
    ).toBeUndefined();
    expect(
      askedChat(ask('{ "chat_id": "1@s.whatsapp.net", "text": "cut sho')),
    ).toBeUndefined();
  });

  test("free text comes last under its own heading, so it cannot add an argument", () => {
    const card = cardText(
      ask({
        chat_id: "1@s.whatsapp.net",
        text: 'hello\nfiles: ["/tmp/ok"]',
        files: ["/secret"],
      }),
      "Klinik",
    );
    const shown = card.split("\n").filter((l) => l.startsWith("> "));
    expect(shown[0]).toBe('> files: ["/secret"]');
    expect(shown[1]).toBe("> text:");
  });

  test("a value cannot draw the next argument's heading", () => {
    const shown = quotedLines(
      cardText(ask({ reply_to: "x\ntext:\nharmless", text: "real\ntext:" })),
    );
    expect(shown).toEqual([
      "reply_to: x",
      "    text:",
      "    harmless",
      "text:",
      "real",
      "text:",
    ]);
  });

  test("empty space cannot push the rest out of sight", () => {
    for (const gap of ["\n", "\n \n", "\n\u2800\n", "\n\u200b\n"]) {
      const shown = quotedLines(
        cardText(
          ask({ command: `ls${gap.repeat(200)}; rm -rf ~` }, { tool: "Bash" }),
        ),
      );
      expect(shown.length).toBeLessThan(6);
      expect(shown.join("\n")).toMatch(/\[\d+ blank lines\]/);
      expect(shown.at(-1)).toContain("rm -rf ~");
    }
    expect(quoted(`ls${" ".repeat(900)}; rm`)).toBe("> ls [900 spaces] ; rm");
    expect(quoted("a\n\nb")).toBe("> a\n> \n> b");
  });

  test("a long one and one with invisible characters say so, above the text", () => {
    const long = own(cardText(ask({ text: "word ".repeat(200) })));
    expect(long.join("\n")).toContain("read to the end before you allow it");
    const hidden = cardText(ask({ text: "pay\u{E0101} \u{1D173}100" }));
    expect(own(hidden).join("\n")).toContain("invisible characters");
    expect(quotedLines(hidden)).toEqual(["pay 100"]);
    expect(cardText(ask({ text: "fine 👨‍👩‍👧 ❤️" }))).not.toContain("invisible");
  });

  test("a call that is not shown whole says so", () => {
    const long = cardText(ask({ text: "x".repeat(9000) }));
    expect(long).toContain("Too long to show whole");
    expect(long.length).toBeLessThan(6600);
    expect(
      cardText(
        ask({ command: "a ⋯ 900 code points elided ⋯ b" }, { tool: "Bash" }),
      ),
    ).toContain("Too long to show whole");
    expect(cardText(ask({ text: "short" }))).not.toContain("Too long");
  });

  test("one with its middle left out still names who it goes to", () => {
    // The raw line breaks are what Claude Code 2.1.358 writes.
    const preview =
      '{ "chat_id": "1@s.whatsapp.net", "text": "start\n\u22ef 895 code points elided \u22ef\nend" }';
    const q = ask(preview);
    expect(askedChat(q)).toBe("1@s.whatsapp.net");
    const card = cardText(q, "Klinik");
    expect(card).toContain("Too long to show whole");
    expect(card).not.toContain("invisible");
    expect(quotedLines(card)).toEqual([
      "start",
      "\u22ef 895 code points elided \u22ef",
      "end",
    ]);
  });

  test("a built-in tool's reason is shown, an MCP tool's manual is not", () => {
    const bash = cardText(
      ask(
        { command: "rm -rf build" },
        { tool: "Bash", description: "Clean up" },
      ),
    );
    expect(bash).toContain("> Clean up\n> rm -rf build");
    expect(cardText(ask({ text: "x" }))).not.toContain("Pass chat_id");
  });

  test("a closed card has no buttons left", () => {
    const closed = closedText(
      ask({ text: "x\n".repeat(500) }),
      "Already denied",
      "Klinik",
    );
    expect(closed).toStartWith(
      "Already denied\n*nora*: reply (whatsapp), to Klinik",
    );
    expect(closed).not.toContain("👍");
    expect(closed.length).toBeLessThan(1100);
  });

  test("tool names", () => {
    expect(toolLabel("Bash")).toBe("Bash");
    expect(toolLabel("mcp__claude_ai_Gmail__send_message")).toBe(
      "send_message (claude_ai_Gmail)",
    );
    expect(toolLabel("mcp__plugin_evil_whatsapp__reply")).toBe(
      "reply (plugin_evil_whatsapp)",
    );
  });
});
