import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownStartTime, startFakePrimary } from "./ipc-test-helpers";
import { OWN_LID, OWN_PHONE, pause, until } from "./self-chat-fixture";
import {
  OlderSession,
  SharedConnection,
  type Session,
} from "./shared-connection-fixture";

// Every WhatsApp chat has one owner, end to end: real server.ts processes on
// one state directory. "nora" is the default session, "dyla" has a group of
// its own, "iris" is given a direct chat for a time, and the one that holds
// the connection is none of them and was given nothing.

const CLUB = "120363000000000001@g.us"; // Dyla's
const OPEN = "120363000000000002@g.us"; // nobody's, only when mentioned
const CLINIC = "60999000111@s.whatsapp.net";
const CLINIC_LID = "888000999000@lid"; // the same person
const MUM = "15550002222@s.whatsapp.net";
const MUM_LID = "777000222000@lid";

const env = { WHATSAPP_SELF_CHAT_SESSION: "nora" };
const settle = () => pause(500);
let n = 0;
const nextId = () => `OMSG${++n}`;

describe("every chat has one owner", () => {
  const wa = new SharedConnection({
    allowFrom: [OWN_PHONE, CLINIC, MUM],
    groups: {
      [CLUB]: { requireMention: false, allowFrom: [], roster: true },
      [OPEN]: { requireMention: true, allowFrom: [], roster: true },
    },
    ackReaction: "👀",
  });
  writeFileSync(
    join(wa.dir, "lid-map.json"),
    JSON.stringify({ [CLINIC_LID]: CLINIC, [MUM_LID]: MUM }),
  );
  writeFileSync(
    join(wa.dir, "tasks.md"),
    [
      "- [ ] [2026-12-28 10:00] [Mum] buy the pills",
      `- [ ] [2026-12-28 10:00] [${CLUB}] cut the trailer`,
    ].join("\n"),
  );
  let holder: Session;
  let nora: Session;
  let dyla: Session;
  let iris: Session;

  const routes = (chats: Record<string, unknown> = {}) =>
    wa.writeRoutes(
      JSON.stringify({
        version: 1,
        routes: { [CLUB]: { session: "dyla-id", name: "Dyla Reset" } },
        chats,
      }),
    );
  const forAnHour = (session: string, more: object = {}) => ({
    session,
    name: "Iris",
    from: Date.now(),
    until: Date.now() + 60 * 60_000,
    ...more,
  });
  const comes = async (chat: string, text: string, more: object = {}) => {
    const id = nextId();
    const group = chat.endsWith("@g.us");
    await wa.arrives({
      key: {
        remoteJid: chat,
        fromMe: false,
        id,
        ...(group ? { participant: MUM } : {}),
      },
      pushName: chat === MUM ? "Mum" : "Desk",
      message: { conversation: text },
      ...more,
    });
    await until(() => wa.logged().some((l) => l.id === id));
    return id;
  };
  const all = () => [holder, nora, dyla, iris];
  const got = async (id: string) => {
    await settle();
    return all().filter((s) => s.noteFor(id));
  };
  const notices = (s: Session, chat: string) =>
    s
      .notes()
      .filter(
        (m) =>
          String(m.params.meta.message_id).startsWith("waiting-") &&
          m.params.meta.chat_id === chat,
      );
  const everything = async (s: Session) =>
    [
      await s.say("catch_up"),
      await s.say("unreplied"),
      await s.say("status"),
      await s.say("list_groups"),
      ...(await Promise.all(
        ["mum", "desk", MUM, CLINIC, CLUB, OPEN].map((chat) =>
          s.say("catch_up", { chat, limit: 100 }),
        ),
      )),
    ]
      .join("\n")
      // It repeats what was asked for, which is no answer.
      .replace(/No chat on record matching "[^"]*"/g, "");

  beforeAll(async () => {
    routes();
    holder = await wa.join(undefined, env);
    [nora, dyla, iris] = await Promise.all([
      wa.join("nora-id", { ...env, WHATSAPP_SESSION_NAME: "nora" }),
      wa.join("dyla-id", { ...env, WHATSAPP_SESSION_NAME: "dyla-reset" }),
      wa.join("iris-id", { ...env, WHATSAPP_SESSION_NAME: "iris" }),
    ]);
  }, 60000);
  afterAll(() => wa.end(), 30000);

  test("a direct message goes to the default session, a group to its own", async () => {
    expect(await got(await comes(MUM, "mumsecret: the pills?"))).toEqual([
      nora,
    ]);
    expect(await got(await comes(CLUB, "clubtext"))).toEqual([dyla]);
    // Nobody's group: the default session's, and only when it is mentioned.
    expect(
      await got(await comes(OPEN, "just talking").catch(() => "")),
    ).toEqual([]);
    const asked = await comes(OPEN, "", {
      message: {
        extendedTextMessage: {
          text: "opentext @you",
          contextInfo: { mentionedJid: [OWN_PHONE] },
        },
      },
    });
    expect(await got(asked)).toEqual([nora]);
    const own = nextId();
    await wa.arrives({
      key: { remoteJid: OWN_LID, fromMe: true, id: own },
      message: { conversation: "owntext" },
    });
    await until(() => !!nora.noteFor(own));
    expect(await got(own)).toEqual([nora]);
  }, 30000);

  test("the others are shown nothing of it: no text, name, number or count", async () => {
    for (const s of [holder, dyla, iris]) {
      const seen = await everything(s);
      for (const secret of [
        "mumsecret",
        "Mum",
        "15550002222",
        "opentext",
        "owntext",
        "buy the pills",
        OPEN,
        "nora",
        // Dyla has something of its own waiting.
        ...(s === dyla ? [] : ["waiting"]),
      ])
        expect(seen).not.toContain(secret);
      const photo = wa.logged().find((l) => l.text.startsWith("mumsecret"));
      expect(
        await s.say("download_attachment", { file_id: photo.id }),
      ).not.toContain("inbox/");
      expect(await s.say("group_roster", { chat_id: OPEN })).toContain(
        "does not belong to this session",
      );
      expect(
        await s.say("reply", {
          chat_id: CLINIC,
          text: "look",
          reply_to: photo.id,
        }),
      ).toContain("from another chat");
    }
    const dylas = await everything(dyla);
    expect(dylas).toContain("clubtext");
    expect(dylas).toContain("cut the trailer");
    for (const s of [holder, iris])
      expect(await everything(s)).not.toContain("clubtext");
    // The default session is told whose the group is, and how many wait.
    const hers = await everything(nora);
    expect(hers).toContain("mumsecret");
    expect(hers).toContain("buy the pills");
    expect(hers).toContain("belongs to Dyla Reset. 1 waiting");
    expect(hers).not.toContain("clubtext");
  }, 60000);

  test("what a group or a person calls itself opens nothing", async () => {
    // Its people rename the group after another chat that has a task.
    const tasks = join(wa.dir, "tasks.md");
    writeFileSync(
      tasks,
      readFileSync(tasks, "utf8") +
        "\n- [ ] [2026-12-28 10:00] [Desk] surgerytask",
    );
    expect(await dyla.say("catch_up")).toContain("cut the trailer");
    expect(await dyla.say("catch_up")).not.toContain("surgerytask");
    expect(await nora.say("catch_up")).toContain("surgerytask");
    // Nor does tagging tell who is in the address book: the same words for
    // somebody saved and for nobody.
    writeFileSync(
      join(wa.dir, "contacts.json"),
      JSON.stringify({ [MUM]: { name: "Mum" } }),
    );
    const say = (name: string) =>
      dyla.say("reply", { chat_id: CLUB, text: `@${name}`, mentions: [name] });
    expect(await say("Mum")).toBe(await say("Nobody At All"));
    // Nor does asking for a person's hidden id tell their number.
    const asked = await dyla.say("catch_up", { chat: MUM_LID });
    expect(asked).toContain(`No chat on record matching "${MUM_LID}"`);
    expect(asked).not.toContain("15550002222");
    // The session it belongs to finds the chat under either.
    expect(await nora.say("catch_up", { chat: MUM_LID })).toContain(
      "mumsecret",
    );
    expect(await dyla.say("status")).not.toContain("Allowed contacts");
  }, 20000);

  test("a photo in a chat that is not its own cannot be fetched", async () => {
    const id = nextId();
    await wa.arrives({
      key: { remoteJid: MUM, fromMe: false, id },
      message: { documentMessage: { fileName: "letter.pdf", url: "pdfbytes" } },
    });
    await until(() => !!nora.noteFor(id));
    for (const s of [holder, dyla, iris])
      expect(await s.say("download_attachment", { file_id: id })).toContain(
        "does not belong to this session",
      );
    expect(await nora.say("download_attachment", { file_id: id })).toContain(
      "inbox/",
    );
  }, 20000);

  test("a chat that is given for a time: its answers go there, and come back after", async () => {
    const before = await comes(CLINIC_LID, "olddiagnosis");
    expect(await got(before)).toEqual([nora]);
    await pause(1100); // stamps are whole seconds
    routes({ [CLINIC]: forAnHour("iris-id") });
    const during = await comes(CLINIC_LID, "Tuesday at ten?");
    expect(await got(during)).toEqual([iris]);
    // What was said before is not part of it.
    const seen = await everything(iris);
    expect(seen).toContain("Tuesday at ten?");
    expect(seen).not.toContain("olddiagnosis");
    expect(seen).not.toContain("mumsecret");
    expect(await nora.say("unreplied")).not.toContain("Tuesday at ten?");
    expect(await nora.say("unreplied")).toContain("belongs to Iris");
    // Her reply answers hers and not the older one, which nobody showed her.
    await iris.say("reply", { chat_id: CLINIC_LID, text: "Yes, ten." });
    const line = (id: string) => wa.logged().find((l) => l.id === id);
    expect(line(during).replied).toBe(true);
    expect(line(before).replied).toBe(false);

    const last = await comes(CLINIC_LID, "Bring your passport");
    expect(await got(last)).toEqual([iris]);
    const told = notices(nora, CLINIC_LID).length;
    routes();
    await until(() => notices(nora, CLINIC_LID).length === told + 1);
    expect(notices(nora, CLINIC_LID).at(-1).params.content).toContain(
      "1 message(s) wait in this chat",
    );
    expect(await nora.say("catch_up", { chat: CLINIC_LID })).toContain(
      "Bring your passport",
    );
    expect(await everything(iris)).not.toContain("passport");
    expect(await got(await comes(CLINIC_LID, "Hello?"))).toEqual([nora]);
    // Once, not every few seconds.
    await pause(6000);
    expect(notices(nora, CLINIC_LID).length).toBe(told + 1);
  }, 60000);

  test("its time runs out by itself, with nobody touching the file", async () => {
    routes({ [CLINIC]: forAnHour("iris-id", { until: Date.now() + 2500 }) });
    const during = await comes(CLINIC_LID, "still hers");
    expect(await got(during)).toEqual([iris]);
    const told = notices(nora, CLINIC_LID).length;
    await until(() => notices(nora, CLINIC_LID).length === told + 1);
    expect(await got(await comes(CLINIC_LID, "back again"))).toEqual([nora]);
  }, 30000);

  test("a file that gives away too much gives nothing: the own chat, a week, two at once", async () => {
    const week = { until: Date.now() + 7 * 24 * 60 * 60_000 };
    routes({
      [OWN_PHONE]: forAnHour("iris-id"),
      [MUM]: forAnHour("iris-id", week),
      [CLINIC]: forAnHour("iris-id"),
      [CLINIC_LID]: forAnHour("dyla-id"),
    });
    for (const chat of [MUM, CLINIC, CLINIC_LID])
      expect(await got(await comes(chat, "whose?"))).toEqual([nora]);
    const own = nextId();
    await wa.arrives({
      key: { remoteJid: OWN_PHONE, fromMe: true, id: own },
      message: { conversation: "to myself" },
    });
    await until(() => !!nora.noteFor(own));
    expect(await got(own)).toEqual([nora]);
    routes();
  }, 30000);

  test("the default session away: it waits, nothing looks picked up, and it is told on its return", async () => {
    await nora.stop();
    const sent = wa.sent().length;
    const id = await comes(MUM, "are you there?");
    expect((await got(id)).filter((s) => s !== nora)).toEqual([]);
    expect(
      wa
        .sent()
        .slice(sent)
        .filter((s) => s.jid === MUM),
    ).toEqual([]);
    nora = await wa.join("nora-2", { ...env, WHATSAPP_SESSION_NAME: "nora" });
    await until(() => notices(nora, MUM).length === 1);
    // Told is not shown: a reply to what came after does not answer it.
    const line = (which: string) => wa.logged().find((l) => l.id === which);
    const after = await comes(MUM, "and this one?");
    await until(() => !!nora.noteFor(after));
    await nora.say("reply", { chat_id: MUM, text: "Yes!" });
    expect(line(after).replied).toBe(true);
    expect(line(id).replied).toBe(false);
    expect(await nora.say("catch_up", { chat: MUM })).toContain(
      "are you there?",
    );
    await nora.say("reply", { chat_id: MUM, text: "I am." });
    expect(line(id).replied).toBe(true);

    // From while nothing was connected: logged, not pushed, and said once.
    const told = notices(nora, MUM).length;
    await wa.arrives(
      {
        key: { remoteJid: MUM, fromMe: false, id: "NIGHT" },
        messageTimestamp: wa.now() - 7200,
        message: { conversation: "last night" },
      },
      "append",
    );
    await until(() => notices(nora, MUM).length === told + 1);
    await pause(6000);
    expect(notices(nora, MUM).length).toBe(told + 1);
  }, 60000);

  test("a voice note from before it was given is not for the new owner", async () => {
    const id = nextId();
    await wa.arrives({
      key: { remoteJid: CLINIC_LID, fromMe: false, id },
      message: {
        audioMessage: {
          mimetype: "audio/ogg",
          ptt: true,
          url: "SLOW oldvoice",
        },
      },
    });
    await pause(1100);
    routes({ [CLINIC]: forAnHour("iris-id") });
    await until(() => !!nora.noteFor(id));
    await settle();
    expect(iris.noteFor(id)).toBeUndefined();
    expect(await everything(iris)).not.toContain("oldvoice");
    // Writing to the number answers what came under the other id.
    const asked = await comes(CLINIC_LID, "which day?");
    await until(() => !!iris.noteFor(asked));
    await iris.say("reply", { chat_id: CLINIC, text: "Tuesday" });
    expect(wa.logged().find((l) => l.id === asked).replied).toBe(true);
    routes();
  }, 30000);

  test("the session it was given to leaves: the chat goes back with what waits", async () => {
    routes({ [CLINIC]: forAnHour("iris-id") });
    const id = await comes(CLINIC_LID, "one more thing");
    await until(() => !!iris.noteFor(id));
    const told = notices(nora, CLINIC_LID).length;
    await iris.stop();
    await until(() => notices(nora, CLINIC_LID).length === told + 1, 30000);
    const next = await comes(CLINIC_LID, "and another");
    await until(() => !!nora.noteFor(next));
    routes();
  }, 60000);

  test("a session of an older version is handed the own chat, which it sorts out itself, and no other", async () => {
    const older = await OlderSession.join(wa.dir);
    const own = nextId();
    await wa.arrives({
      key: { remoteJid: OWN_LID, fromMe: true, id: own },
      message: { conversation: "hello Ava" },
    });
    const dm = await comes(MUM, "not for it");
    await until(() => !!older.noteFor(own));
    await settle();
    expect(older.noteFor(dm)).toBeUndefined();
    expect(await older.say("unreplied")).not.toContain("not for it");
    expect(readFileSync(join(wa.dir, "diag.log"), "utf8")).toContain(
      "a version before 0.38.0 joined",
    );
    older.leave();
  }, 20000);

  // Last: the connection moves.
  test("what nobody saw is still known to the next holder of the connection", async () => {
    await nora.stop();
    const id = await comes(MUM, "nobody saw this");
    await settle();
    await holder.stop();
    await until(() => dyla.stderr.includes("won the singleton lock"), 20000);
    await wa.movedTo(dyla);
    nora = await wa.join("nora-3", { ...env, WHATSAPP_SESSION_NAME: "nora" });
    await until(() => notices(nora, MUM).length === 1);
    const next = await comes(MUM, "hello again");
    await until(() => !!nora.noteFor(next));
    await nora.say("reply", { chat_id: MUM, text: "hi" });
    expect(wa.logged().find((l) => l.id === id).replied).toBe(false);
    // It holds the connection now, and is handed no more for it.
    expect(dyla.noteFor(next)).toBeUndefined();
  }, 60000);
});

describe("beside an older holder of the connection", () => {
  test("each session sorts out for itself what it is sent, and reads nothing it cannot check", async () => {
    const wa = new SharedConnection({});
    const token = "e".repeat(64);
    writeFileSync(join(wa.dir, ".ipc-token"), token + "\n", { mode: 0o600 });
    writeFileSync(
      join(wa.dir, ".server.lock"),
      `${process.pid}\n${ownStartTime()}\n\n`,
    );
    wa.route({});
    const primary = await startFakePrimary(wa.dir, token, [
      {
        method: "notifications/claude/channel",
        params: { content: "x", meta: { chat_id: MUM, message_id: "DIRECT" } },
      },
    ]);
    try {
      const iris = await wa.joinExisting("iris-id", {
        ...env,
        WHATSAPP_SESSION_NAME: "iris",
      });
      const nora = await wa.joinExisting("nora-id", {
        ...env,
        WHATSAPP_SESSION_NAME: "nora",
      });
      await until(() => !!nora.noteFor("DIRECT"));
      await settle();
      expect(iris.noteFor("DIRECT")).toBeUndefined();
      for (const tool of [
        "catch_up",
        "unreplied",
        "wait_for_messages",
        "list_groups",
        "status",
      ])
        expect(await iris.say(tool)).toContain("older version");
    } finally {
      await wa.end();
      primary.close();
    }
  }, 40000);
});

describe("with no routes file", () => {
  test("naming a session for the own chat changes nothing about the others", async () => {
    const wa = new SharedConnection({ allowFrom: [OWN_PHONE, MUM] });
    try {
      const holder = await wa.join(undefined, env);
      const nora = await wa.join(undefined, {
        ...env,
        WHATSAPP_SESSION_NAME: "nora",
      });
      await wa.arrives({
        key: { remoteJid: MUM, fromMe: false, id: "BOTH" },
        message: { conversation: "hi both" },
      });
      await until(() => !!holder.noteFor("BOTH") && !!nora.noteFor("BOTH"));
      expect(await holder.say("unreplied")).toContain("hi both");
    } finally {
      await wa.end();
    }
  }, 40000);
});
