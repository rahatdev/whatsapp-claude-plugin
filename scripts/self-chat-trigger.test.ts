import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OWN_LID,
  OWN_PHONE,
  startSelfChatServer,
  until,
} from "./self-chat-fixture";

// The self-chat trigger word, end to end: WHATSAPP_SELF_CHAT_TRIGGER=nora on
// the real server.ts. Only a message, or a voice transcript, that starts with
// the word reaches Claude; every other self-chat message is logged as the
// owner's note and must not look picked up (no ack reaction, no "typing…").
// The ack reaction is configured so its absence is a real check.

const {
  send,
  tool,
  toolText,
  upsert,
  now,
  loggedLines,
  sends,
  channelNotes,
  noteFor,
  settle,
  notifications,
  stateDir,
} = startSelfChatServer({
  // The fixture already limits typing to the single update at pickup, which
  // is still recorded, so "no typing" is a real check.
  env: { WHATSAPP_SELF_CHAT_TRIGGER: "Nora" },
  access: { ackReaction: "👀" },
});

const voice = (id: string, said: string) => ({
  key: { remoteJid: OWN_LID, fromMe: true, id },
  message: {
    audioMessage: { ptt: true, mimetype: "audio/ogg; codecs=opus", url: said },
  },
});
// Everything the server sent into the self-chat since `from`: replies,
// reactions and presence updates alike.
const sentSince = (from: number) => sends().slice(from);
const ownerNote = (id: string) =>
  loggedLines().find((l) => l.id === id && l.direction === "out");

describe("self-chat trigger word (WHATSAPP_SELF_CHAT_TRIGGER)", () => {
  test("a note is logged even as the first message after start", async () => {
    // Nothing has been through the inbound route yet, so the note path relies
    // on what the server knows about its own @lid from connecting alone.
    const before = sends().length;
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "TRIG-FIRST-NOTE" },
      message: { conversation: "first thing: water the plants" },
    });
    await until(() => !!ownerNote("TRIG-FIRST-NOTE"));
    expect(channelNotes().length).toBe(0);
    expect(sentSince(before)).toEqual([]);
  }, 20000);

  test("typed text that starts with the word reaches Claude unchanged", async () => {
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "TRIG-TEXT-YES" },
      message: { conversation: "Hey Nora, what is on my calendar?" },
    });
    await until(() => !!noteFor("TRIG-TEXT-YES"));
    expect(noteFor("TRIG-TEXT-YES").params.content).toBe(
      "Hey Nora, what is on my calendar?",
    );
    expect(loggedLines().find((l) => l.id === "TRIG-TEXT-YES")).toMatchObject({
      direction: "in",
      replied: false,
    });
    await until(() => sends().some((s) => s.content.react === "👀"));
    expect(
      sends().some(
        (s) => s.jid === OWN_LID && s.content.presence === "composing",
      ),
    ).toBe(true);
  }, 20000);

  test("typed text without the word is an owner note: logged, never notified or acked", async () => {
    const before = { notes: channelNotes().length, sends: sends().length };
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "TRIG-TEXT-NO" },
      message: { conversation: "buy milk on the way home" },
    });
    await until(() => !!ownerNote("TRIG-TEXT-NO"));
    await settle();
    expect(channelNotes().length).toBe(before.notes);
    expect(sentSince(before.sends)).toEqual([]);
    expect(ownerNote("TRIG-TEXT-NO")).toMatchObject({
      text: "buy milk on the way home",
      by: "owner",
      replied: true,
    });
    expect(toolText(await tool("unreplied"))).not.toContain("buy milk");
  }, 20000);

  test("a note to self does not mark a waiting command as answered", async () => {
    // TRIG-TEXT-YES above is still waiting, and TRIG-TEXT-NO came after it.
    expect(loggedLines().find((l) => l.id === "TRIG-TEXT-YES")?.replied).toBe(
      false,
    );
    expect(toolText(await tool("unreplied"))).toContain(
      "what is on my calendar?",
    );
  }, 20000);

  test("a voice note whose transcript starts with the word is delivered, then acked", async () => {
    await upsert(voice("TRIG-VOICE-YES", "Nora. Remind me to call the bank."));
    await until(() => !!noteFor("TRIG-VOICE-YES"));
    expect(noteFor("TRIG-VOICE-YES").params.content).toBe(
      "[Voice message] Nora. Remind me to call the bank.",
    );
    // Its own ack, by the id it reacts to: an earlier test acked a text.
    await until(() =>
      sends().some(
        (s) => s.content.react === "👀" && s.content.to === "TRIG-VOICE-YES",
      ),
    );
  }, 20000);

  test("a voice note without the word is a note: transcript logged, no ack, no typing", async () => {
    const before = { notes: channelNotes().length, sends: sends().length };
    await upsert(voice("TRIG-VOICE-NO", "pick up the dry cleaning"));
    await until(() => !!ownerNote("TRIG-VOICE-NO"));
    await settle();
    expect(channelNotes().length).toBe(before.notes);
    expect(sentSince(before.sends)).toEqual([]);
    expect(ownerNote("TRIG-VOICE-NO")).toMatchObject({
      text: "[Voice message] pick up the dry cleaning",
      attachment_kind: "voice",
      by: "owner",
      replied: true,
    });
  }, 20000);

  test("a voice note whose transcription fails is not delivered while a trigger is set", async () => {
    const before = { notes: channelNotes().length, sends: sends().length };
    await upsert(voice("TRIG-VOICE-FAIL", "FAIL nora do the thing"));
    await until(() => !!ownerNote("TRIG-VOICE-FAIL"));
    await settle();
    expect(channelNotes().length).toBe(before.notes);
    expect(sentSince(before.sends)).toEqual([]);
    expect(ownerNote("TRIG-VOICE-FAIL")).toMatchObject({
      attachment_kind: "voice",
      by: "owner",
    });
    const diag = join(stateDir(), "diag.log");
    expect(existsSync(diag) && readFileSync(diag, "utf8")).toContain(
      "self-chat voice note not delivered: transcription failed",
    );
  }, 20000);

  test("a voice note whose download fails is not delivered either", async () => {
    const before = { notes: channelNotes().length, sends: sends().length };
    await upsert(voice("TRIG-VOICE-NODL", "nora NODOWNLOAD do the thing"));
    await until(() => !!ownerNote("TRIG-VOICE-NODL"));
    await settle();
    expect(channelNotes().length).toBe(before.notes);
    expect(sentSince(before.sends)).toEqual([]);
    expect(ownerNote("TRIG-VOICE-NODL")).toMatchObject({
      attachment_kind: "voice",
    });
  }, 20000);

  test("a photo whose caption starts with the word is delivered", async () => {
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "TRIG-PHOTO-CAPTION" },
      message: {
        imageMessage: {
          mimetype: "image/jpeg",
          url: "whiteboard",
          caption: "nora, file this whiteboard",
        },
      },
    });
    await until(() => !!noteFor("TRIG-PHOTO-CAPTION"));
    expect(noteFor("TRIG-PHOTO-CAPTION").params.content).toBe(
      "nora, file this whiteboard",
    );
    expect(noteFor("TRIG-PHOTO-CAPTION").params.meta.image_path).toBeTruthy();
  }, 20000);

  test("a permission reply in a disappearing-messages chat needs no word either", async () => {
    send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "pqrst",
        tool_name: "Bash",
        description: "Fixture approval",
        input_preview: '{"command":"echo fixture"}',
      },
    });
    await until(() => sends().some((s) => s.content.text?.includes("[pqrst]")));
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "TRIG-YES-EPHEMERAL" },
      message: {
        ephemeralMessage: { message: { conversation: "yes pqrst" } },
      },
    });
    await until(() =>
      notifications.some(
        (n) =>
          n.method === "notifications/claude/channel/permission" &&
          n.params.request_id === "pqrst" &&
          n.params.behavior === "allow",
      ),
    );
    expect(loggedLines().some((l) => l.id === "TRIG-YES-EPHEMERAL")).toBe(
      false,
    );
  }, 20000);

  test("a backlog voice note cannot be checked, so it is a note, not unreplied", async () => {
    await upsert(
      {
        ...voice("TRIG-VOICE-BACKLOG", "nora this was sent while offline"),
        messageTimestamp: now() - 3600,
      },
      "append",
    );
    await until(() => !!ownerNote("TRIG-VOICE-BACKLOG"));
    expect(
      loggedLines().some(
        (l) => l.id === "TRIG-VOICE-BACKLOG" && l.direction === "in",
      ),
    ).toBe(false);
  }, 20000);

  test("a photo with no caption has no word to check, so it is a note", async () => {
    const before = channelNotes().length;
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "TRIG-PHOTO" },
      message: { imageMessage: { mimetype: "image/jpeg", url: "receipt" } },
    });
    await until(() => !!ownerNote("TRIG-PHOTO"));
    await settle();
    expect(channelNotes().length).toBe(before);
    expect(ownerNote("TRIG-PHOTO")).toMatchObject({ attachment_kind: "image" });
  }, 20000);

  test("a permission reply needs no trigger word", async () => {
    const before = channelNotes().length;
    send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "fghij",
        tool_name: "Bash",
        description: "Fixture approval",
        input_preview: '{"command":"echo fixture"}',
      },
    });
    await until(() => sends().some((s) => s.content.text?.includes("[fghij]")));
    expect(sends().find((s) => s.content.text?.includes("[fghij]")).jid).toBe(
      OWN_PHONE,
    );
    await upsert({
      key: { remoteJid: OWN_LID, fromMe: true, id: "TRIG-YES" },
      message: { conversation: "yes fghij" },
    });
    await until(() =>
      notifications.some(
        (n) =>
          n.method === "notifications/claude/channel/permission" &&
          n.params.request_id === "fghij" &&
          n.params.behavior === "allow",
      ),
    );
    await settle();
    expect(channelNotes().length).toBe(before);
    expect(loggedLines().some((l) => l.id === "TRIG-YES")).toBe(false);
  }, 20000);

  test("Claude's reply into the self-chat is still never routed back", async () => {
    const before = channelNotes().length;
    const result = await tool("reply", {
      chat_id: OWN_LID,
      text: "Nora here: two meetings today.",
    });
    expect(result.isError).toBeFalsy();
    await settle();
    expect(channelNotes().length).toBe(before);
    expect(loggedLines().find((l) => l.id === "TRIG-TEXT-YES")?.replied).toBe(
      true,
    );
  }, 20000);
});
