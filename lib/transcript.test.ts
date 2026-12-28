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
    const long = `start ${"m".repeat(50)} finish`;
    expect(same("start ⋯ 50 code points elided ⋯ finish", long)).toBe(true);
    expect(same("start ⋯ 50 code points elided ⋯ finished", long)).toBe(false);
    expect(sameCall('{"x":"one"}', { x: "one", files: ["/x"] })).toBe(false);
    expect(sameCall('{"files":["/a"]}', { files: ["/b"] })).toBe(false);
    expect(sameCall('{"files":["/a"]}', { files: ["/a"] })).toBe(true);
    expect(sameCall('{ "text": "cut', { text: "cut" })).toBe(false);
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
