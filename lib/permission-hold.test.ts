import { describe, expect, test } from "bun:test";
import {
  callMatchesRequest,
  DEFAULT_PERMISSION_HOLD_MS,
  PermissionHold,
  permissionHoldMs,
  previewChatId,
} from "./permission-hold";

const REPLY = "mcp__plugin_whatsapp-channel_whatsapp__reply";
const SELF = "252333707526385@lid";
// The preview as Claude Code sends it: pretty JSON, cut short.
const preview = `{ "chat_id": "${SELF}", "text": "Visa: 2 sessions, not really mergeable as-is (different re`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("permissionHoldMs", () => {
  test("unset or junk is the default", () => {
    expect(permissionHoldMs(undefined)).toBe(DEFAULT_PERMISSION_HOLD_MS);
    expect(permissionHoldMs("")).toBe(DEFAULT_PERMISSION_HOLD_MS);
    expect(permissionHoldMs("soon")).toBe(DEFAULT_PERMISSION_HOLD_MS);
    expect(permissionHoldMs("-5")).toBe(DEFAULT_PERMISSION_HOLD_MS);
  });
  test("a number is used, 0 included, capped at a minute", () => {
    expect(permissionHoldMs("0")).toBe(0);
    expect(permissionHoldMs("1500")).toBe(1500);
    expect(permissionHoldMs("999999")).toBe(60_000);
  });
});

describe("previewChatId", () => {
  test("reads the chat from pretty or compact JSON", () => {
    expect(previewChatId(preview)).toBe(SELF);
    expect(previewChatId(`{"chat_id":"x@g.us","text":"hi"}`)).toBe("x@g.us");
  });
  test("no chat named is undefined", () => {
    expect(previewChatId(`{"command":"ls"}`)).toBeUndefined();
  });
});

describe("callMatchesRequest", () => {
  test("same tool, same chat", () => {
    expect(callMatchesRequest(REPLY, SELF, "reply", { chat_id: SELF })).toBe(
      true,
    );
  });
  test("same tool, another chat, is a different call", () => {
    expect(
      callMatchesRequest(REPLY, SELF, "reply", { chat_id: "1@s.whatsapp.net" }),
    ).toBe(false);
  });
  test("another tool never matches, even by suffix of a longer name", () => {
    expect(callMatchesRequest(REPLY, SELF, "react", { chat_id: SELF })).toBe(
      false,
    );
    expect(
      callMatchesRequest("mcp__x__auto_reply", undefined, "reply", {}),
    ).toBe(false);
  });
  test("a request naming no chat matches on the tool alone", () => {
    expect(
      callMatchesRequest("mcp__x__status", undefined, "status", undefined),
    ).toBe(true);
  });
});

describe("PermissionHold", () => {
  test("a request whose tool runs in the hold is never relayed", async () => {
    const sent: string[] = [];
    const hold = new PermissionHold(40);
    hold.hold("abcde", REPLY, preview, () => sent.push("abcde"));
    expect(hold.toolRan("reply", { chat_id: SELF, text: "hi" })).toBe("abcde");
    await wait(80);
    expect(sent).toEqual([]);
    expect(hold.size).toBe(0);
  });

  test("a request nobody approves is relayed after the hold", async () => {
    const sent: string[] = [];
    const hold = new PermissionHold(40);
    hold.hold("abcde", REPLY, preview, () => sent.push("abcde"));
    await wait(10);
    expect(sent).toEqual([]);
    await wait(70);
    expect(sent).toEqual(["abcde"]);
    expect(hold.size).toBe(0);
  });

  test("a call to another chat leaves the request held", async () => {
    const sent: string[] = [];
    const hold = new PermissionHold(40);
    hold.hold("abcde", REPLY, preview, () => sent.push("abcde"));
    expect(hold.toolRan("reply", { chat_id: "1@s.whatsapp.net" })).toBe(
      undefined,
    );
    await wait(80);
    expect(sent).toEqual(["abcde"]);
  });

  test("one call answers one request, the oldest", async () => {
    const sent: string[] = [];
    const hold = new PermissionHold(40);
    hold.hold("first", REPLY, preview, () => sent.push("first"));
    hold.hold("second", REPLY, preview, () => sent.push("second"));
    expect(hold.toolRan("reply", { chat_id: SELF })).toBe("first");
    await wait(80);
    expect(sent).toEqual(["second"]);
  });

  test("a hold of 0 relays at once", () => {
    const sent: string[] = [];
    new PermissionHold(0).hold("abcde", REPLY, preview, () =>
      sent.push("abcde"),
    );
    expect(sent).toEqual(["abcde"]);
  });
});
