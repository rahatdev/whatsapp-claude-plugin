import { describe, expect, test } from "bun:test";
import {
  CONTACT,
  OWN_LID,
  startSelfChatServer,
  until,
} from "./self-chat-fixture";

// WHATSAPP_SELF_CHAT_SESSION, end to end on the real server.ts: the owner's
// own chat is pushed only into the named session. Two servers, one named
// "nora" and one not, each with its own state directory.

const other = startSelfChatServer({
  env: { WHATSAPP_SELF_CHAT_SESSION: "Nora" },
});
const nora = startSelfChatServer({
  env: { WHATSAPP_SELF_CHAT_SESSION: "nora", CLAUDE_CODE_AGENT: "nora" },
});

describe("a session that is not the self-chat handler", () => {
  test("is not handed self-chat messages, which still wait in the log", async () => {
    await other.upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "HANDLER-OTHER-1" },
      message: { conversation: "nora, what is on today?" },
    });
    await until(() =>
      other.loggedLines().some((l) => l.id === "HANDLER-OTHER-1"),
    );
    await other.settle();
    expect(other.noteFor("HANDLER-OTHER-1")).toBeUndefined();
    expect(
      other.loggedLines().find((l) => l.id === "HANDLER-OTHER-1"),
    ).toMatchObject({ direction: "in", replied: false });
  }, 20000);

  test("is still handed every other chat", async () => {
    await other.upsert({
      key: { remoteJid: CONTACT, fromMe: false, id: "HANDLER-OTHER-CONTACT" },
      message: { conversation: "are you free tomorrow?" },
    });
    await until(() => !!other.noteFor("HANDLER-OTHER-CONTACT"));
  }, 20000);

  test("is not handed /new from the self-chat", async () => {
    await other.upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "HANDLER-OTHER-NEW" },
      message: { conversation: "/new" },
    });
    await until(() =>
      other.sends().some((s) => s.content.text?.includes("Context cleared")),
    );
    await other.settle();
    expect(other.noteFor("HANDLER-OTHER-NEW")).toBeUndefined();
  }, 20000);

  test("is told which session handles the self-chat", () => {
    expect(other.instructions()).toContain(
      'is handled by the "nora" session, not this one',
    );
  });
});

describe("the self-chat handler", () => {
  test("is handed self-chat messages", async () => {
    await nora.upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "HANDLER-NORA-1" },
      message: { conversation: "what is on today?" },
    });
    await until(() => !!nora.noteFor("HANDLER-NORA-1"));
    expect(nora.noteFor("HANDLER-NORA-1").params.meta.self_chat).toBe("true");
  }, 20000);

  test("is handed /new from the self-chat", async () => {
    await nora.upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "HANDLER-NORA-NEW" },
      message: { conversation: "/new" },
    });
    await until(() => !!nora.noteFor("HANDLER-NORA-NEW"));
    expect(nora.noteFor("HANDLER-NORA-NEW").params.meta.self_chat).toBe("true");
  }, 20000);

  test("says at startup that it is the handler", () => {
    expect(nora.stderr()).toContain('self-chat handler is "nora"');
    expect(nora.stderr()).toContain("so it is handed the self-chat");
    expect(other.stderr()).toContain("so it is not handed the self-chat");
  });

  test("is not told to leave the self-chat alone", () => {
    expect(nora.instructions()).toContain("self_chat");
    expect(nora.instructions()).not.toContain("is handled by the");
  });
});
