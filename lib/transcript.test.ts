import { describe, expect, test } from "bun:test";
import { findCall, openOwnQuestion, sameCall } from "./transcript";

// Lines as Claude Code 2.1.358 writes them.
const call = (id: string, input: unknown, name = "Bash") =>
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-28T08:36:45.993Z",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name, input }],
    },
  });
const result = (id: string, content: unknown, is_error?: boolean) =>
  JSON.stringify({
    type: "user",
    timestamp: "2026-12-28T08:37:09.790Z",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content,
          ...(is_error ? { is_error } : {}),
        },
      ],
    },
  });
const REFUSED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
const at = Date.parse("2026-12-28T08:36:46.081Z");
const request = { tool: "Bash", preview: '{ "command": "touch a.txt" }', at };

describe("reading an answer from the transcript", () => {
  test("open, then allowed, denied or over", () => {
    const asked = call("t1", { command: "touch a.txt" });
    expect(findCall(asked, request)).toEqual({ id: "t1" });
    expect(findCall(`${asked}\n${result("t1", "ok")}`, request)?.outcome).toBe(
      "allowed",
    );
    expect(
      findCall(`${asked}\n${result("t1", REFUSED, true)}`, request)?.outcome,
    ).toBe("denied");
    expect(
      findCall(`${asked}\n${result("t1", "exit 1", true)}`, request)?.outcome,
    ).toBe("over");
  });

  test("the same call answered before this question came does not answer it", () => {
    const old = `${call("t0", { command: "touch a.txt" })}\n${result("t0", "ok")}`;
    expect(
      findCall(old, { ...request, at: Date.parse("2026-12-28T09:00:00Z") }),
    ).toBeNull();
    expect(
      findCall(`${old}\n${call("t1", { command: "touch a.txt" })}`, request),
    ).toEqual({ id: "t1" });
  });

  test("a call that was another question's, or ran before, is not this one's", () => {
    const over = `${call("t1", { command: "touch a.txt" })}\n${result("t1", "ok")}`;
    expect(findCall(over, request)?.toString()).toBeTruthy();
    expect(findCall(over, request, new Set(["t1"]))).toBeNull();
  });

  test("two calls that fit: it says so instead of taking one", () => {
    const two = `${call("t1", { command: "touch a.txt" })}\n${call("t2", { command: "touch a.txt" })}`;
    expect(findCall(two, request)).toBe("unclear");
    // Both over: neither is known to be the one that was asked about.
    expect(
      findCall(`${two}\n${result("t1", "ok")}\n${result("t2", "ok")}`, request),
    ).toBeNull();
    // The first is over, so what is asked now is the second.
    expect(findCall(`${two}\n${result("t1", "ok")}`, request)).toEqual({
      id: "t2",
    });
  });

  test("another call, a copy, a torn line and odd input are not it", () => {
    expect(
      findCall(call("t1", { command: "touch b.txt" }), request),
    ).toBeNull();
    expect(
      findCall(call("t1", { command: "touch a.txt" }, "Write"), request),
    ).toBeNull();
    const line = call("t1", { command: "touch a.txt" });
    expect(
      findCall(line.replace('"assistant"', '"api-request-blob"'), request),
    ).toBeNull();
    expect(findCall(line.slice(20), request)).toBeNull();
    for (const odd of ["", null, 7, [1]])
      expect(findCall(call("t1", odd), request)).toBeNull();
  });

  test("the same to the letter, but for what Claude Code changes", () => {
    const same = (shown: string, real: unknown) =>
      sameCall(JSON.stringify({ x: shown }), { x: real });
    expect(same("one two", "one\n\n  two\u200b")).toBe(true);
    expect(same("rm -rf ./x", "rm -rf /x")).toBe(false);
    expect(same("key [REDACTED] end", "key sk-123 end")).toBe(true);
    expect(same("key [REDACTED] end", "key sk-123 other")).toBe(false);
    expect(sameCall('{"x":"one"}', { x: "one", files: ["/x"] })).toBe(false);
    expect(sameCall('{"files":["/a"]}', { files: ["/b"] })).toBe(false);
    expect(sameCall('{"files":["/a"]}', { files: ["/a"] })).toBe(true);
    expect(sameCall('{ "text": "cut', { text: "cut" })).toBe(false);
  });
});

// Taken from a real session (Claude Code 2.1.358).
describe("previews as Claude Code writes them", () => {
  test("quotes, joiners and the rest of an odd text", () => {
    const preview =
      '{ "chat_id": "6@s.whatsapp.net", "text": "q\\" a\u00b7 b\u00b7 c\u00b7 d\u00b7 e\u2014 g\u2026 h` i* s\u2764 t\u{1f468} \u{1f469} \u{1f467} z\\\\n end" }';
    const input = {
      chat_id: "6@s.whatsapp.net",
      text: 'q" a\u2019 b\u2018 c\u201c d\u201d e\u2014 g\u2026 h` i* s\u2764\ufe0f t\u{1f468}\u200d\u{1f469}\u200d\u{1f467} z\\n end',
    };
    expect(sameCall(preview, input)).toBe(true);
    expect(sameCall(preview, { ...input, text: input.text + "s" })).toBe(false);
    expect(
      sameCall(preview, { ...input, text: input.text.replace("e", "f") }),
    ).toBe(false);
  });

  const numbers = (to: number) =>
    Array.from({ length: to }, (_, i) => `${i + 1} `).join("");
  // 3498 characters stay, half on each side.
  const shorten = (text: string) =>
    `{ "chat_id": "6@s.whatsapp.net", "text": "${text.slice(0, 1749).trim()}\n\u22ef ${text.length - 3498} code points elided \u22ef\n${text.slice(-1749)}" }`;
  const input = { chat_id: "6@s.whatsapp.net", text: numbers(1100) };

  test("a long text, with its middle left out", () => {
    const preview = shorten(input.text);
    expect(preview).toContain("\n\u22ef 895 code points elided \u22ef\n");
    expect(sameCall(preview, input)).toBe(true);
    expect(sameCall(preview, { ...input, text: `${input.text}1101` })).toBe(
      false,
    );
    // The same at both ends, and longer or shorter between them.
    const middle =
      input.text.slice(0, 2000) + "x".repeat(40) + input.text.slice(2000);
    expect(sameCall(preview, { ...input, text: middle })).toBe(false);
    expect(findCall(call("t1", input), { tool: "Bash", preview, at })).toEqual({
      id: "t1",
    });
  });

  test("a huge value with masked parts is given up on, not searched for seconds", () => {
    const text = "ab".repeat(500_000);
    const start = performance.now();
    expect(sameCall('{"x":"a [REDACTED] zz [REDACTED] b"}', { x: text })).toBe(
      false,
    );
    expect(performance.now() - start).toBeLessThan(1500);
  });

  test("a text that only talks about the mark is compared like any other", () => {
    const text = "a\n\u22ef 5 code points elided \u22ef\nb";
    const preview = JSON.stringify({ text });
    expect(sameCall(preview, { text })).toBe(true);
    expect(sameCall(preview, { text: "a 12345 b" })).toBe(false);
  });
});

describe("a question of Claude's own", () => {
  const ask = call(
    "q1",
    { questions: [{ question: "Tea or coffee?" }] },
    "AskUserQuestion",
  );
  test("holds the session while it is the last thing said", () => {
    expect(openOwnQuestion(ask)).toBe("Tea or coffee?");
    expect(
      openOwnQuestion(
        `${ask}\n${JSON.stringify({ type: "queue-operation", x: "user" })}`,
      ),
    ).toBe("Tea or coffee?");
    expect(openOwnQuestion(call("p", { plan: "x" }, "ExitPlanMode"))).toBe(
      "Is this plan good to go?",
    );
  });
  test("and no longer once answered or passed by", () => {
    expect(openOwnQuestion(`${ask}\n${result("q1", "Tea")}`)).toBeNull();
    expect(openOwnQuestion(`${ask}\n${call("t2", {})}`)).toBeNull();
    expect(openOwnQuestion("")).toBeNull();
  });
});
