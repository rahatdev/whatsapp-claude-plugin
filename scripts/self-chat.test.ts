import { describe, expect, test } from "bun:test";
import {
  CONTACT,
  OWN_LID,
  OWN_PHONE,
  startSelfChatServer,
  until,
} from "./self-chat-fixture";

// The note-to-self setup, end to end, with no trigger word set: everything
// the owner sends in "Message yourself" goes to Claude. The fixture is in
// self-chat-fixture.ts; self-chat-trigger.test.ts covers the trigger word.

const {
  send,
  tool,
  toolText,
  upsert,
  reaction,
  loggedLines,
  sends,
  channelNotes,
  noteFor,
  settle,
  notifications,
} = startSelfChatServer();

describe("owner commands Claude from their own note-to-self chat", () => {
  test("typed text reaches Claude, the log and unreplied", async () => {
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "SELF-TEXT-1" },
      message: { conversation: "what is on my calendar today?" },
    });
    await until(() => !!noteFor("SELF-TEXT-1"));
    const note = noteFor("SELF-TEXT-1");
    expect(note.params.content).toBe("what is on my calendar today?");
    expect(note.params.meta.chat_id).toBe(OWN_LID);
    // Marks it as the owner's own words, for the agent.
    expect(note.params.meta.self_chat).toBe("true");
    const line = loggedLines().find((l) => l.id === "SELF-TEXT-1");
    expect(line).toMatchObject({ direction: "in", replied: false });
    expect(toolText(await tool("unreplied"))).toContain(
      "what is on my calendar today?",
    );
  }, 20000);

  test("a voice note is transcribed by the whisper script and delivered as text", async () => {
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "SELF-VOICE-OK" },
      message: {
        audioMessage: {
          ptt: true,
          mimetype: "audio/ogg; codecs=opus",
          url: "remind me to call the bank",
        },
      },
    });
    await until(() => !!noteFor("SELF-VOICE-OK"));
    const note = noteFor("SELF-VOICE-OK");
    expect(note.params.content).toBe(
      "[Voice message] remind me to call the bank",
    );
    expect(note.params.meta.attachment_file_id).toBeUndefined();
    expect(loggedLines().find((l) => l.id === "SELF-VOICE-OK")).toMatchObject({
      direction: "in",
      replied: false,
    });
  }, 20000);

  test("a voice note whose transcription fails arrives as a downloadable attachment", async () => {
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "SELF-VOICE-FAIL" },
      message: {
        audioMessage: {
          ptt: true,
          mimetype: "audio/ogg; codecs=opus",
          url: "FAIL this one",
        },
      },
    });
    await until(() => !!noteFor("SELF-VOICE-FAIL"));
    const meta = noteFor("SELF-VOICE-FAIL").params.meta;
    expect(meta.attachment_kind).toBe("voice");
    expect(meta.attachment_file_id).toBe("SELF-VOICE-FAIL");
    expect(noteFor("SELF-VOICE-FAIL").params.content).toBe("(voice)");
  }, 20000);

  test("a replay of an already-delivered self-chat message is not delivered twice", async () => {
    const before = channelNotes().length;
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "SELF-TEXT-1" },
      message: { conversation: "what is on my calendar today?" },
    });
    await settle();
    expect(channelNotes().length).toBe(before);
    expect(loggedLines().filter((l) => l.id === "SELF-TEXT-1").length).toBe(1);
  }, 20000);

  test("Claude's reply into the self-chat is never routed back to Claude", async () => {
    const before = channelNotes().length;
    const result = await tool("reply", {
      chat_id: OWN_LID,
      text: "You have two meetings today.",
    });
    expect(result.isError).toBeFalsy();
    const echo = sends().find(
      (s) => s.content.text === "You have two meetings today.",
    );
    expect(echo).toBeTruthy();
    await settle();
    expect(channelNotes().length).toBe(before);
    expect(
      loggedLines().some((l) => l.id === echo.id && l.direction === "in"),
    ).toBe(false);
    // The reply answered the command.
    expect(loggedLines().find((l) => l.id === "SELF-TEXT-1")?.replied).toBe(
      true,
    );
  }, 20000);

  test("an echo handled before the send even returns is still recognised as ours", async () => {
    const before = channelNotes().length;
    const result = await tool("reply", {
      chat_id: OWN_LID,
      text: "[early echo] done.",
    });
    expect(result.isError).toBeFalsy();
    const echo = sends().find((s) => s.content.text === "[early echo] done.");
    expect(echo).toBeTruthy();
    await settle();
    expect(channelNotes().length).toBe(before);
    expect(
      loggedLines().some((l) => l.id === echo.id && l.direction === "in"),
    ).toBe(false);
  }, 20000);

  test("a permission reply typed in the self-chat is claimed, not delivered as chat", async () => {
    const before = channelNotes().length;
    send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "abcde",
        tool_name: "Bash",
        description: "Fixture approval",
        input_preview: '{"command":"echo fixture"}',
      },
    });
    await until(() => sends().some((s) => s.content.text?.includes("[abcde]")));
    expect(sends().find((s) => s.content.text?.includes("[abcde]")).jid).toBe(
      OWN_PHONE,
    );
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "SELF-YES" },
      message: { conversation: "yes abcde" },
    });
    await until(() =>
      notifications.some(
        (n) =>
          n.method === "notifications/claude/channel/permission" &&
          n.params.request_id === "abcde" &&
          n.params.behavior === "allow",
      ),
    );
    await settle();
    // Neither the request's own echo nor the "yes" became a chat message.
    expect(channelNotes().length).toBe(before);
    expect(sends().some((s) => s.content.react === "✅")).toBe(true);
  }, 20000);

  test("the agent cannot approve its own permission request", async () => {
    const decided = () =>
      notifications.filter(
        (n) =>
          n.method === "notifications/claude/channel/permission" &&
          n.params.request_id === "klmno",
      );
    send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "klmno",
        tool_name: "Bash",
        description: "Fixture approval",
        input_preview: '{"command":"echo fixture"}',
      },
    });
    await until(() => sends().some((s) => s.content.text?.includes("[klmno]")));
    const request = sends().find((s) => s.content.text?.includes("[klmno]"));
    // 1. The react tool refuses a permission request outright.
    const refused = await tool("react", {
      chat_id: request.jid,
      message_id: request.id,
      emoji: "👍",
    });
    expect(refused.isError).toBe(true);
    expect(toolText(refused)).toContain("refusing to react");
    // 2. A 👍 whose own message id this server sent is ignored, though with
    //    the owner as the linked account it reads as the owner's (fromMe).
    const ours = sends().find(
      (s) => s.content.text === "You have two meetings today.",
    );
    expect(ours).toBeTruthy();
    await reaction([
      {
        key: { remoteJid: request.jid, fromMe: true, id: request.id },
        reaction: {
          text: "👍",
          key: { remoteJid: OWN_LID, fromMe: true, id: ours.id },
        },
      },
    ]);
    await settle();
    expect(decided()).toEqual([]);
    // 3. The owner's own 👍 still approves.
    await reaction([
      {
        key: { remoteJid: request.jid, fromMe: true, id: request.id },
        reaction: {
          text: "👍",
          key: { remoteJid: OWN_LID, fromMe: true, id: "OWNER-THUMB" },
        },
      },
    ]);
    await until(() => decided().length === 1);
    expect(decided()[0].params.behavior).toBe("allow");
  }, 20000);

  // Claude Code relays a permission request while a hook may approve it at
  // once (Flightdeck approves a session's replies to the owner's own chat).
  // The card waits a moment; the call running meanwhile means it was
  // approved, and the phone is not asked about a reply already sent.
  const replyRequest = (request_id: string, chat_id: string) =>
    send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id,
        tool_name: "mcp__plugin_whatsapp-channel_whatsapp__reply",
        description: "Reply on WhatsApp.",
        input_preview: `{ "chat_id": "${chat_id}", "text": "Visa: 2 sessions, not really mergeable as-is (different re`,
      },
    });
  const cardFor = (id: string) =>
    sends().find((s) => s.content.text?.includes(`[${id}]`));

  test("a reply approved by a hook before the card goes out is never relayed", async () => {
    replyRequest("hookd", OWN_LID);
    const result = await tool("reply", {
      chat_id: OWN_LID,
      text: "Visa: 2 sessions, not really mergeable as-is.",
    });
    expect(result.isError).toBeFalsy();
    await new Promise((r) => setTimeout(r, 4000));
    expect(cardFor("hookd")).toBeUndefined();
  }, 20000);

  test("a request nobody answers here still reaches the phone, after the hold", async () => {
    replyRequest("waitd", CONTACT);
    // A reply to another chat is a different call, not this one approved.
    await tool("reply", { chat_id: OWN_LID, text: "unrelated note" });
    await new Promise((r) => setTimeout(r, 1000));
    expect(cardFor("waitd")).toBeUndefined();
    await until(() => !!cardFor("waitd"));
    expect(cardFor("waitd").jid).toBe(OWN_PHONE);
  }, 20000);

  test("a reaction the owner adds in the self-chat is neither delivered nor acked", async () => {
    const before = { notes: channelNotes().length, sends: sends().length };
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "SELF-REACT" },
      message: {
        reactionMessage: {
          key: { remoteJid: OWN_LID, fromMe: true, id: "SELF-TEXT-1" },
          text: "👍",
        },
      },
    });
    await settle();
    expect(channelNotes().length).toBe(before.notes);
    expect(sends().length).toBe(before.sends);
    expect(loggedLines().some((l) => l.id === "SELF-REACT")).toBe(false);
  }, 20000);

  test("the owner typing in any other chat is still only logged as a hand reply", async () => {
    await upsert({
      key: { remoteJid: CONTACT, fromMe: false, id: "CONTACT-IN" },
      message: { conversation: "are you free tomorrow?" },
    });
    await until(() => !!noteFor("CONTACT-IN"));
    expect(noteFor("CONTACT-IN").params.meta.self_chat).toBeUndefined();
    const before = channelNotes().length;
    await upsert({
      key: { remoteJid: CONTACT, fromMe: true, id: "OWNER-HAND" },
      message: { conversation: "yes, after 3" },
    });
    await until(() => loggedLines().some((l) => l.id === "OWNER-HAND"));
    await settle();
    expect(channelNotes().length).toBe(before);
    expect(loggedLines().find((l) => l.id === "OWNER-HAND")).toMatchObject({
      direction: "out",
      by: "owner",
      replied: true,
    });
    expect(loggedLines().find((l) => l.id === "CONTACT-IN")?.replied).toBe(
      true,
    );
  }, 20000);
});
