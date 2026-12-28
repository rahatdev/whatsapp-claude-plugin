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
const none = new Set<string>();

describe("reading an answer from the transcript", () => {
  test("open, then allowed, denied or over", () => {
    const asked = call("t1", { command: "touch a.txt" });
    expect(findCall(asked, request, none)).toEqual({ id: "t1" });
    expect(
      findCall(`${asked}\n${result("t1", "ok")}`, request, none)?.outcome,
    ).toBe("allowed");
    expect(
      findCall(`${asked}\n${result("t1", REFUSED, true)}`, request, none)
        ?.outcome,
    ).toBe("denied");
    expect(
      findCall(`${asked}\n${result("t1", "exit 1", true)}`, request, none)
        ?.outcome,
    ).toBe("over");
  });

  test("the same call answered before this question came does not answer it", () => {
    const old = `${call("t0", { command: "touch a.txt" })}\n${result("t0", "ok")}`;
    expect(
      findCall(
        old,
        { ...request, at: Date.parse("2026-12-28T09:00:00Z") },
        none,
      ),
    ).toBeNull();
    expect(
      findCall(
        `${old}\n${call("t1", { command: "touch a.txt" })}`,
        request,
        none,
      ),
    ).toEqual({ id: "t1" });
  });

  test("a call cut off with its session is not mistaken for the new one", () => {
    const text = `${call("dead", { command: "touch a.txt" })}\n${call("t1", { command: "touch a.txt" })}`;
    expect(findCall(text, request, none)?.id).toBe("t1");
  });

  test("another call, another question's call, a copy and a torn line are not it", () => {
    expect(
      findCall(call("t1", { command: "touch b.txt" }), request, none),
    ).toBeNull();
    expect(
      findCall(call("t1", { command: "touch a.txt" }, "Write"), request, none),
    ).toBeNull();
    expect(
      findCall(
        call("t1", { command: "touch a.txt" }),
        request,
        new Set(["t1"]),
      ),
    ).toBeNull();
    const line = call("t1", { command: "touch a.txt" });
    expect(
      findCall(
        line.replace('"assistant"', '"api-request-blob"'),
        request,
        none,
      ),
    ).toBeNull();
    expect(findCall(line.slice(20), request, none)).toBeNull();
  });

  test("a preview Claude Code changed still fits, one it did not has to fit", () => {
    expect(sameCall('{ "text": "one two" }', { text: "one\n\n  two" })).toBe(
      true,
    );
    expect(
      sameCall('{ "text": "a ⋯ 9 code points elided ⋯ b" }', {
        text: "anything",
      }),
    ).toBe(true);
    expect(sameCall('{ "text": "one" }', { text: "two" })).toBe(false);
    expect(sameCall('{ "text": "one" }', { text: "one", files: ["/x"] })).toBe(
      false,
    );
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
