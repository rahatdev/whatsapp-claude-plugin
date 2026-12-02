import { describe, expect, test } from "bun:test";
import {
  notHandlerInstruction,
  selfChatHandler,
  sessionName,
  withholdFromSession,
} from "./self-chat-handler";

describe("sessionName", () => {
  test("an explicit name wins over the agent", () => {
    expect(
      sessionName({
        WHATSAPP_SESSION_NAME: " Ops ",
        CLAUDE_CODE_AGENT: "nora",
      }),
    ).toBe("ops");
  });
  test("a Flightdeck agent is named by its agent id", () => {
    expect(sessionName({ CLAUDE_CODE_AGENT: "Nora" })).toBe("nora");
  });
  test("a plain session has no name", () => {
    expect(sessionName({})).toBe("");
  });
});

describe("selfChatHandler", () => {
  test("unset or blank is no handler", () => {
    expect(selfChatHandler({})).toBeNull();
    expect(selfChatHandler({ WHATSAPP_SELF_CHAT_SESSION: "  " })).toBeNull();
  });
  test("a name is folded like a session name", () => {
    expect(selfChatHandler({ WHATSAPP_SELF_CHAT_SESSION: " Nora" })).toBe(
      "nora",
    );
  });
});

describe("withholdFromSession", () => {
  const selfChat = { content: "hi", meta: { self_chat: "true" } };
  const contact = { content: "hi", meta: { chat_id: "x" } };

  test("no handler: everything is pushed, as before", () => {
    expect(withholdFromSession(selfChat, null, "")).toBe(false);
  });
  test("the handler is handed self-chat messages", () => {
    expect(withholdFromSession(selfChat, "nora", "nora")).toBe(false);
  });
  test("every other session, named or not, is not", () => {
    expect(withholdFromSession(selfChat, "nora", "")).toBe(true);
    expect(withholdFromSession(selfChat, "nora", "ops")).toBe(true);
  });
  test("other chats and odd params are never withheld", () => {
    expect(withholdFromSession(contact, "nora", "")).toBe(false);
    expect(withholdFromSession(undefined, "nora", "")).toBe(false);
    expect(withholdFromSession({ meta: { self_chat: true } }, "nora", "")).toBe(
      false,
    );
  });
});

test("the instruction names the handler", () => {
  expect(notHandlerInstruction("nora")).toContain('"nora" session');
});
