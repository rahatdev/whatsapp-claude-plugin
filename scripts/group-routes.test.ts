import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { aesEncryptGCM, hmacSign, proto } from "@whiskeysockets/baileys";
import { agedOutKey } from "../lib/message-view";
import { optionHash } from "../lib/polls";
import { ownStartTime, startFakePrimary } from "./ipc-test-helpers";
import { OWN_PHONE, pause, until } from "./self-chat-fixture";
import {
  OlderSession,
  SharedConnection,
  textOf,
  type Session,
} from "./shared-connection-fixture";

// One WhatsApp group for one session, end to end: real server.ts processes on
// one state directory, sharing one (fake) connection.

const CLUB = "120363000000000001@g.us"; // tied to "owner"
const OPEN = "120363000000000002@g.us"; // tied to nobody
const AWAY = "120363000000000003@g.us"; // tied, but its owner is not running
const VOICE = "120363000000000004@g.us"; // tied to "owner", no cron job
const PAT = "15550002222@s.whatsapp.net";
const EVERY_MINUTE =
  '## Cron Jobs\n- **Digest**: post the digest (cron: "* * * * *")\n';

const access = {
  allowFrom: [OWN_PHONE, PAT],
  groups: {
    [CLUB]: { requireMention: false, allowFrom: [], roster: true },
    [OPEN]: { requireMention: false, allowFrom: [] },
    [AWAY]: { requireMention: false, allowFrom: [] },
    [VOICE]: { requireMention: false, allowFrom: [] },
  },
  ackReaction: "👀",
};

let count = 0;
const nextId = () => `MSG${++count}`;
const inGroup = (group: string, id: string) => ({
  remoteJid: group,
  participant: PAT,
  fromMe: false,
  id,
});
// Anything another session was wrongly handed is on its way within this.
const settle = () => pause(500);

describe("sessions sharing one connection", () => {
  const wa = new SharedConnection(access);
  const share = join(wa.root, "share");
  let holder: Session; // holds the connection, not the owner
  let owner: Session;
  let plain: Session; // was given neither variable
  let older: OlderSession;

  const toOwner = (files: string | undefined = share) => ({
    [CLUB]: { session: "owner", name: "Studio", files },
    [AWAY]: { session: null, name: "Night Desk" },
    [VOICE]: { session: "owner", name: "Studio" },
  });

  beforeAll(async () => {
    mkdirSync(share);
    for (const group of [CLUB, OPEN, AWAY]) {
      mkdirSync(join(wa.dir, "groups", group), { recursive: true });
      writeFileSync(join(wa.dir, "groups", group, "config.md"), EVERY_MINUTE);
    }
    wa.route(toOwner());
    holder = await wa.join("holder");
    owner = await wa.join("owner");
    plain = await wa.join();
    older = await OlderSession.join(wa.dir);
  }, 60000);
  afterAll(async () => {
    older.leave();
    await wa.end();
  }, 30000);

  const everyone = () => [holder, owner, plain, older];
  const others = () => [holder, plain, older];

  async function onlyOwnerGets(id: string) {
    await until(() => !!owner.noteFor(id));
    await settle();
    expect(others().filter((s) => s.noteFor(id))).toEqual([]);
  }

  test("a tied group's message reaches its session alone", async () => {
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: { conversation: "is the cut ready?" },
    });
    await onlyOwnerGets(id);
    expect(owner.noteFor(id).params.content).toBe("is the cut ready?");
  }, 20000);

  test("every other chat reaches every session without a group of its own", async () => {
    const group = nextId();
    const dm = nextId();
    await wa.arrives({
      key: inGroup(OPEN, group),
      message: { conversation: "hello all" },
    });
    await wa.arrives({
      key: { remoteJid: PAT, fromMe: false, id: dm },
      message: { conversation: "hello you" },
    });
    for (const id of [group, dm])
      await until(() => others().every((s) => s.noteFor(id)));
    await settle();
    // People it does not work for write in its group: nothing else is for it.
    for (const id of [group, dm]) expect(owner.noteFor(id)).toBeUndefined();
    expect(await owner.say("unreplied")).not.toContain("hello");
    expect(await owner.say("catch_up")).not.toContain("Pat");
    expect(await owner.say("catch_up", { chat: PAT })).toContain(
      "No chat on record",
    );
    expect(await owner.say("list_groups")).not.toContain(OPEN);
    expect(await owner.say("status")).not.toContain(OPEN);
  }, 20000);

  test("an edit and a photo with a caption reach its session alone", async () => {
    const edit = nextId();
    await wa.arrives({
      key: inGroup(CLUB, edit),
      message: { editedMessage: { message: { conversation: "the cut 2?" } } },
    });
    await onlyOwnerGets(edit);
    const photo = nextId();
    await wa.arrives({
      key: inGroup(CLUB, photo),
      message: {
        imageMessage: { mimetype: "image/jpeg", url: "pic", caption: "this" },
      },
    });
    await onlyOwnerGets(photo);
    expect(owner.noteFor(photo).params.meta.image_path).toBeTruthy();
  }, 20000);

  test("a voice note goes to whoever the group belongs to when its words are ready", async () => {
    const id = nextId();
    await wa.arrives({
      key: inGroup(VOICE, id),
      message: {
        audioMessage: {
          mimetype: "audio/ogg; codecs=opus",
          ptt: true,
          url: "SLOW voice words",
        },
      },
    });
    await pause(500);
    wa.route({
      ...toOwner(),
      [VOICE]: { session: "holder", name: "Desk" },
    });
    await until(() => !!holder.noteFor(id));
    await settle();
    expect(holder.noteFor(id).params.content).toContain("SLOW voice words");
    expect([owner, plain, older].filter((s) => s.noteFor(id))).toEqual([]);
    wa.route(toOwner());
  }, 20000);

  test("a poll vote reaches its session alone", async () => {
    const said = await owner.say("send_poll", {
      chat_id: CLUB,
      question: "Which one?",
      options: ["A", "B"],
    });
    const pollId = said.match(/id: (\w+)/)![1];
    const poll = JSON.parse(readFileSync(join(wa.dir, "polls.json"), "utf8"));
    const secret = JSON.stringify(poll).match(/"secret":"([^"]+)"/)![1];
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: {
        pollUpdateMessage: {
          pollCreationMessageKey: { id: pollId, remoteJid: CLUB, fromMe: true },
          vote: sealVote(["B"], pollId, OWN_PHONE, PAT, secret),
        },
      },
    });
    await onlyOwnerGets(id);
    expect(owner.noteFor(id).params.meta.option).toBe("B");
  }, 20000);

  // Both were the primary's session's alone before, which here is not the one
  // the group belongs to.
  test("/new reaches its session alone", async () => {
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: { conversation: "/new" },
    });
    await onlyOwnerGets(id);
    const open = nextId();
    await wa.arrives({
      key: inGroup(OPEN, open),
      message: { conversation: "/new" },
    });
    await until(() => !!holder.noteFor(open));
    await settle();
    expect([owner, plain, older].filter((s) => s.noteFor(open))).toEqual([]);
  }, 20000);

  test("a scheduled task reaches its session alone, and nobody when it is away", async () => {
    const crons = (s: { notes?(): any[]; received?: any[] }, group: string) =>
      (s.notes?.() ?? s.received ?? []).filter(
        (n) =>
          n.params.meta.chat_id === group &&
          String(n.params.meta.message_id).startsWith("cron-"),
      ).length;
    // One may have fired while the test before had the holder tied to a group.
    const before = [owner, plain, older].map((s) => crons(s, OPEN));
    await until(() => crons(owner, CLUB) > 0 && crons(holder, OPEN) > 0, 70000);
    await settle();
    expect(others().map((s) => crons(s, CLUB))).toEqual([0, 0, 0]);
    expect([owner, plain, older].map((s) => crons(s, OPEN))).toEqual(before);
    expect(everyone().map((s) => crons(s, AWAY))).toEqual([0, 0, 0, 0]);
    expect(holder.stderr).toContain("cron skipped");
  }, 90000);

  test("with its session away, a message waits and nothing looks picked up", async () => {
    const before = wa.sent().length;
    const id = nextId();
    await wa.arrives({
      key: inGroup(AWAY, id),
      message: { conversation: "anyone there?" },
    });
    const reset = nextId();
    await wa.arrives({
      key: inGroup(AWAY, reset),
      message: { conversation: "/new" },
    });
    await until(() => wa.logged().some((l) => l.id === reset));
    await settle();
    expect(everyone().filter((s) => s.noteFor(id) || s.noteFor(reset))).toEqual(
      [],
    );
    expect(wa.logged().find((l) => l.id === id).replied).toBe(false);
    // No 👀, no "typing…", no "context cleared".
    expect(
      wa
        .sent()
        .slice(before)
        .filter((s) => s.jid === AWAY),
    ).toEqual([]);
  }, 20000);

  // ── Reading ──────────────────────────────────────────────────────────

  test("the reading tools give the others whose it is and how many wait, no more", async () => {
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      pushName: "Quentin",
      message: {
        documentMessage: {
          mimetype: "application/pdf",
          fileName: "budget.pdf",
          caption: "topsecret budget",
          url: "pdfbytes",
        },
      },
    });
    await until(() => !!owner.noteFor(id));
    // A backlog line, from while nothing was connected: only ever read, never
    // pushed.
    const late = nextId();
    await wa.arrives(
      {
        key: inGroup(CLUB, late),
        pushName: "Quentin",
        messageTimestamp: wa.now() - 7200,
        message: { conversation: "topsecret from last night" },
      },
      "append",
    );
    await until(() => wa.logged().some((l) => l.id === late));
    const waiting = wa
      .logged()
      .filter((l) => l.chat_id === CLUB && !l.replied).length;
    expect(waiting).toBeGreaterThan(1);

    for (const session of others()) {
      const seen = [
        await session.say("catch_up"),
        await session.say("catch_up", { chat: CLUB, limit: 100 }),
        await session.say("unreplied"),
        await session.say("unreplied", { chat_id: CLUB }),
        await session.say("wait_for_messages"),
        await session.say("download_attachment", { file_id: id }),
        await session.say("group_roster", { chat_id: CLUB }),
      ];
      for (const text of seen) {
        expect(text).not.toContain("topsecret");
        expect(text).not.toContain("budget.pdf");
        expect(text).not.toContain("Quentin");
        expect(text).not.toContain(id);
        expect(text).not.toContain("inbox/");
      }
      for (const text of seen.slice(0, 5)) {
        expect(text).toContain("belongs to Studio");
        expect(text).toContain(`${waiting} waiting`);
      }
      expect(seen[5]).toContain("belongs to Studio");
      expect(seen[5]).toContain(`${waiting} message(s) waiting`);
      expect(await session.say("catch_up")).toContain(
        "belongs to Night Desk, which is not running",
      );
      expect(await session.say("status")).toContain("belongs to Studio");
    }

    expect(await owner.say("catch_up", { chat: CLUB, limit: 100 })).toContain(
      "topsecret from last night",
    );
    expect(await owner.say("unreplied")).toContain("topsecret budget");
    expect(await owner.say("download_attachment", { file_id: id })).toContain(
      "inbox/",
    );
    expect(await owner.say("status")).toContain(`files for it from ${share}`);
  }, 60000);

  test("a waiting tied group does not make wait_for_messages return at once, nor the count nag", async () => {
    // Everything else answered, so only the tied groups are waiting.
    await holder.say("reply", { chat_id: OPEN, text: "ok" });
    await holder.say("reply", { chat_id: PAT, text: "ok" });
    const said = await holder.say("react", {
      chat_id: OPEN,
      message_id: "MSG2",
      emoji: "👍",
    });
    expect(said).toBe("reacted");
    // It has to be waiting still, and then to end on what this session may see.
    let answered = false;
    const waited = holder.say("wait_for_messages").then((text) => {
      answered = true;
      return text;
    });
    await pause(3000);
    expect(answered).toBe(false);
    const id = nextId();
    await wa.arrives({
      key: { remoteJid: PAT, fromMe: false, id },
      message: { conversation: "this ends the wait" },
    });
    const text = await waited;
    expect(text).toContain("1 unreplied message(s)");
    expect(text).toContain("this ends the wait");
    expect(text).toContain("belongs to Studio");
  }, 20000);

  test("an open task of a tied group is shown to its session alone", async () => {
    writeFileSync(
      join(wa.dir, "tasks.md"),
      `- [ ] [2026-01-01 10:00] [${CLUB}] recut the ending\n- [ ] [2026-01-01 10:00] [Pat] book a table\n`,
    );
    for (const session of others()) {
      const text = await session.say("catch_up");
      expect(text).toContain("book a table");
      expect(text).not.toContain("recut");
    }
    expect(await owner.say("catch_up")).toContain("recut the ending");
  }, 20000);

  // Hashed ids of chats whose waiting messages aged out: a number, but one that
  // would send the others looking for what is not theirs.
  test("what aged out in a tied group is said to its session alone", async () => {
    const file = join(wa.dir, ".aged-out-chats.json");
    writeFileSync(file, JSON.stringify({ [agedOutKey(AWAY)]: Date.now() }));
    for (const session of everyone())
      expect(await session.say("catch_up")).not.toContain("older than");
    wa.route({ ...toOwner(), [AWAY]: { session: "owner", name: "Studio" } });
    // Read first: a reply answers only what its session has seen, and a group
    // with something waiting is listed instead of counted as aged out.
    await owner.say("catch_up", { chat: AWAY, limit: 100 });
    await owner.say("reply", { chat_id: AWAY, text: "here now" });
    expect(await owner.say("catch_up")).toContain("older than");
    expect(await holder.say("catch_up")).not.toContain("older than");
    writeFileSync(file, "{}");
    wa.route(toOwner());
  }, 20000);

  test("nobody in a group answers a permission request", async () => {
    // Even with the group itself put down as the owner by hand.
    const path = join(wa.dir, "access.json");
    const before = readFileSync(path, "utf8");
    const edited = JSON.parse(before);
    edited.allowFrom.push(CLUB);
    edited.owner = CLUB;
    writeFileSync(path, JSON.stringify(edited));
    holder.send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "abcde",
        tool_name: "Bash",
        description: "run it",
        input_preview: "ls",
      },
    });
    const card = () =>
      wa.sent().find((s) => s.content.text?.includes("[abcde]"));
    await until(() => !!card());
    const yes = nextId();
    await wa.arrives({
      key: inGroup(CLUB, yes),
      message: { conversation: "yes abcde" },
    });
    await holder.control("/reaction", [
      {
        key: { remoteJid: CLUB, fromMe: true, id: card().id },
        reaction: { text: "👍", key: { remoteJid: CLUB, id: nextId() } },
      },
    ]);
    // It is an ordinary message, for the group's session.
    await onlyOwnerGets(yes);
    expect(
      holder.notifications.filter((n) => n.method.endsWith("/permission")),
    ).toEqual([]);
    writeFileSync(path, before);
  }, 20000);

  test("another session's reply does not answer what waits there", async () => {
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: { conversation: "still waiting" },
    });
    await until(() => !!owner.noteFor(id));
    await plain.say("reply", { chat_id: CLUB, text: "passing through" });
    await plain.say("send_poll", {
      chat_id: CLUB,
      question: "Mine?",
      options: ["A", "B"],
    });
    expect(wa.logged().find((l) => l.id === id).replied).toBe(false);
    await owner.say("reply", { chat_id: CLUB, text: "on it" });
    expect(wa.logged().find((l) => l.id === id).replied).toBe(true);
  }, 20000);

  test("no message can be pointed at across the group's wall", async () => {
    const inside = nextId();
    const outside = nextId();
    await wa.arrives({
      key: inGroup(CLUB, inside),
      message: { conversation: "inside" },
    });
    await wa.arrives({
      key: { remoteJid: PAT, fromMe: false, id: outside },
      message: { documentMessage: { fileName: "private.pdf", url: "x" } },
    });
    await until(() => !!owner.noteFor(inside) && !!holder.noteFor(outside));
    for (const [chat_id, message_id] of [
      [CLUB, outside],
      [PAT, inside],
    ]) {
      const text = `crossing ${message_id}`;
      expect(
        await owner.say("reply", { chat_id, text, reply_to: message_id }),
      ).toContain("another chat");
      expect(
        await owner.say("react", { chat_id, message_id, emoji: "👍" }),
      ).toContain("another chat");
      expect(
        await owner.say("edit_message", { chat_id, message_id, text }),
      ).toContain("another chat");
      expect(wa.sent().some((s) => s.content.text === text)).toBe(false);
    }
    await owner.say("reply", {
      chat_id: CLUB,
      text: "quoting inside",
      reply_to: inside,
    });
    expect(
      wa.sent().find((s) => s.content.text === "quoting inside").quoted,
    ).toBe(inside);
  }, 20000);

  // ── Files ────────────────────────────────────────────────────────────

  test("a file for the group leaves from its folder only, whoever asks", async () => {
    writeFileSync(join(share, "cut.txt"), "the cut");
    writeFileSync(join(wa.root, "elsewhere", "secret.txt"), "SECRET");
    writeFileSync(join(wa.dir, "inbox", "photo.txt"), "from another chat");
    symlinkSync(
      join(wa.root, "elsewhere", "secret.txt"),
      join(share, "link.txt"),
    );
    for (const session of everyone()) {
      const text = `with a file ${count++}`;
      const ask = (file: string) =>
        session.say("reply", { chat_id: CLUB, text, files: [file] });
      for (const file of [
        join(wa.root, "elsewhere", "secret.txt"),
        `${share}/../elsewhere/secret.txt`,
        join(share, "link.txt"),
        join(wa.dir, "inbox", "photo.txt"),
      ])
        expect(await ask(file)).toContain("refusing to send");
      // Refused before anything went out, the text included.
      expect(wa.sent().some((s) => s.content.text === text)).toBe(false);
      expect(await ask(join(share, "cut.txt"))).toContain("sent 2 parts");
    }
    const files = wa.sent().filter((s) => s.jid === CLUB && s.content.media);
    expect(files.length).toBe(4);
    expect(new Set(files.map((s) => s.content.media.head))).toEqual(
      new Set(["the cut"]),
    );
    // The same file to a group that is not tied: nothing changed there.
    expect(
      await owner.say("reply", {
        chat_id: OPEN,
        text: "open",
        files: [join(wa.root, "elsewhere", "secret.txt")],
      }),
    ).toContain("sent 2 parts");
  }, 40000);

  test("the folder is the one in force when the file is sent, and none means none", async () => {
    const other = join(wa.root, "elsewhere");
    const ask = (file: string) =>
      owner.say("reply", { chat_id: CLUB, text: "", files: [file] });
    wa.route(toOwner(other));
    expect(await ask(join(share, "cut.txt"))).toContain("can only come from");
    expect(await ask(join(other, "secret.txt"))).toContain("sent");
    wa.route({ [CLUB]: { session: "owner", name: "Studio" } });
    expect(await ask(join(other, "secret.txt"))).toContain(
      "no folder is chosen",
    );
    wa.route(toOwner());
  }, 20000);

  test("a video over 16 MB goes as a document of its own type, streamed", async () => {
    const film = join(share, "film.mp4");
    writeFileSync(film, "filmstart");
    truncateSync(film, 20 * 1024 * 1024);
    for (const chat_id of [CLUB, OPEN])
      expect(
        await owner.say("reply", { chat_id, text: "film", files: [film] }),
      ).toContain("sent 2 parts");
    const films = wa
      .sent()
      .filter((s) => s.content.media?.fileName === "film.mp4");
    expect(films.map((s) => s.jid)).toEqual([CLUB, OPEN]);
    for (const s of films)
      expect(s.content.media).toMatchObject({
        kind: "document",
        mimetype: "video/mp4",
        bytes: 20 * 1024 * 1024,
        streamed: true,
      });
    truncateSync(film, 5 * 1024 * 1024);
    await owner.say("reply", { chat_id: CLUB, text: "clip", files: [film] });
    expect(
      wa
        .sent()
        .filter((s) => s.content.media)
        .at(-1),
    ).toMatchObject({
      content: { media: { kind: "video", streamed: false } },
    });
    truncateSync(film, 101 * 1024 * 1024);
    expect(
      await owner.say("reply", { chat_id: CLUB, text: "big", files: [film] }),
    ).toContain("max 100MB");
  }, 40000);

  // ── Change ───────────────────────────────────────────────────────────

  test("a new route holds from the next message, and a broken file changes nothing", async () => {
    wa.route({ [CLUB]: { session: "holder", name: "Desk" } });
    const moved = nextId();
    await wa.arrives({
      key: inGroup(CLUB, moved),
      message: { conversation: "for the desk" },
    });
    await until(() => !!holder.noteFor(moved));
    await settle();
    expect([owner, plain, older].filter((s) => s.noteFor(moved))).toEqual([]);
    expect(await owner.say("unreplied")).not.toContain("for the desk");
    expect(await holder.say("unreplied")).toContain("for the desk");

    writeFileSync(wa.routesFile, '{"version":1,"rou');
    const during = nextId();
    await wa.arrives({
      key: inGroup(CLUB, during),
      message: { conversation: "while it is written" },
    });
    const elsewhere = nextId();
    await wa.arrives({
      key: inGroup(OPEN, elsewhere),
      message: { conversation: "not affected" },
    });
    await until(() => [owner, plain, older].every((s) => s.noteFor(elsewhere)));
    expect(!!holder.noteFor(during)).toBe(true);
    expect([owner, plain, older].filter((s) => s.noteFor(during))).toEqual([]);

    wa.route({});
    const free = nextId();
    await wa.arrives({
      key: inGroup(CLUB, free),
      message: { conversation: "for everyone again" },
    });
    await until(() => everyone().every((s) => s.noteFor(free)));
    wa.route(toOwner());
  }, 30000);

  test("its session goes away and comes back to what waited", async () => {
    await owner.stop();
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: { conversation: "said while away" },
    });
    await until(() => wa.logged().some((l) => l.id === id));
    await settle();
    expect(others().filter((s) => s.noteFor(id))).toEqual([]);

    owner = await wa.join("owner");
    expect(await owner.say("catch_up")).toMatch(/@?\d+/);
    expect(await owner.say("catch_up", { chat: CLUB, limit: 100 })).toContain(
      "said while away",
    );
    const next = nextId();
    await wa.arrives({
      key: inGroup(CLUB, next),
      message: { conversation: "welcome back" },
    });
    await onlyOwnerGets(next);
  }, 40000);

  // Last: it ends the session that held the connection. The one that takes it
  // over was given no variables, and holds to what it learned.
  test("the rule survives the connection moving to a session without the variables", async () => {
    await owner.stop();
    await holder.stop();
    await until(() => plain.stderr.includes("won the singleton lock"), 20000);
    await wa.movedTo(plain);
    owner = await wa.join("owner");
    older = await OlderSession.join(wa.dir);
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: { conversation: "new connection, same rule" },
    });
    await until(() => !!owner.noteFor(id));
    await settle();
    expect([plain, older].filter((s) => s.noteFor(id))).toEqual([]);
    expect(await plain.say("unreplied")).not.toContain("same rule");
  }, 60000);
});

describe("signals and waiting messages of a tied group", () => {
  const wa = new SharedConnection(access);
  // The kept-up "typing…" and the blue ticks, which the others run without.
  const env = {
    WHATSAPP_TYPING_MAX_MINUTES: "5",
    WHATSAPP_READ_RECEIPTS: "1",
  };
  let holder: Session;
  let owner: Session;
  const tie = (session: string | null) =>
    wa.route({ [CLUB]: { session, name: "Studio" } });
  const inClub = () =>
    wa
      .sent()
      .filter((s) => s.jid === CLUB)
      .map((s) => s.content);
  const notices = (s: Session) =>
    s
      .notes()
      .filter((n) => String(n.params.meta.message_id).startsWith("waiting-"));

  beforeAll(async () => {
    tie("owner");
    holder = await wa.join("holder", env);
    owner = await wa.join("owner", env);
  }, 60000);
  afterAll(() => wa.end(), 30000);

  test("blue ticks and typing follow its session, and no other can fake them", async () => {
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: { conversation: "one" },
    });
    await until(() => inClub().some((c) => c.read === id));
    expect(
      inClub()
        .filter((c) => c.presence)
        .at(-1).presence,
    ).toBe("composing");
    const before = inClub().length;
    for (const [tool, args] of [
      ["set_presence", { chat_id: CLUB, state: "paused" }],
      ["mark_read", { chat_id: CLUB, message_id: id }],
    ] as const)
      expect(await holder.say(tool, args)).toContain("belongs to Studio");
    await holder.say("reply", { chat_id: CLUB, text: "passing" });
    expect(inClub().slice(before)).toEqual([{ text: "passing" }]);
    await owner.say("reply", { chat_id: CLUB, text: "done" });
    expect(inClub().at(-1)).toEqual({ presence: "paused" });
  }, 20000);

  test("typing stops when its session leaves while a voice note is transcribed", async () => {
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: {
        audioMessage: { mimetype: "audio/ogg", ptt: true, url: "SLOW words" },
      },
    });
    await pause(500);
    tie(null);
    await until(() => wa.logged().some((l) => l.id === id));
    await settle();
    expect(owner.noteFor(id)).toBeUndefined();
    expect(inClub().at(-1)).toEqual({ presence: "paused" });
  }, 20000);

  test("what nobody was handed is announced once, by number, and not answered unseen", async () => {
    // Left waiting by the test before; now the group has its session again.
    tie("owner");
    await until(() => notices(owner).length === 1, 12000);
    const text = notices(owner)[0].params.content;
    expect(text).toContain("1 message(s)");
    expect(text).not.toContain("SLOW");

    const next = nextId();
    await wa.arrives({
      key: inGroup(CLUB, next),
      message: { conversation: "next one" },
    });
    await until(() => !!owner.noteFor(next));
    const answer = await owner.say("reply", { chat_id: CLUB, text: "sure" });
    const waiting = () => wa.logged().filter((l) => !l.replied);
    expect(waiting().map((l) => l.text)).toEqual([
      "[Voice message] SLOW words",
    ]);
    expect(answer).toContain("1 unreplied");

    expect(await owner.say("catch_up", { chat: CLUB })).toContain("SLOW words");
    await owner.say("reply", { chat_id: CLUB, text: "that too" });
    expect(waiting()).toEqual([]);
    await pause(5500);
    expect(notices(owner).length).toBe(1);
    expect(notices(holder)).toEqual([]);
  }, 40000);

  test("a session that names a bad routes file silences nobody", async () => {
    for (const routes of [join(wa.root, "nowhere.json"), wa.root]) {
      const stray = await OlderSession.join(wa.dir, { routes });
      const open = nextId();
      const tied = nextId();
      for (const [group, id] of [
        [OPEN, open],
        [CLUB, tied],
      ])
        await wa.arrives({
          key: inGroup(group, id),
          message: { conversation: "hi" },
        });
      await until(() => [holder, stray].every((s) => s.noteFor(open)));
      await until(() => !!owner.noteFor(tied));
      await settle();
      expect(!!holder.noteFor(tied) || !!stray.noteFor(tied)).toBe(false);
      stray.leave();
    }
  }, 30000);
});

// A file that is gone says nothing about the groups it tied, and a session that
// passes by with a file of its own must not untie them.
describe("a routes file that is gone, beside another one", () => {
  const wa = new SharedConnection(access);
  const share = join(wa.root, "share");
  afterAll(() => wa.end(), 30000);

  test("still ties its groups: nothing is handed over, shown or sent", async () => {
    mkdirSync(share);
    writeFileSync(join(share, "cut.txt"), "the cut");
    const secret = join(wa.root, "elsewhere", "secret.txt");
    writeFileSync(secret, "SECRET");
    // A Cloud API account's state directory: it has no linked-device login.
    const cloud = join(wa.root, "cloud-account");
    mkdirSync(join(cloud, "inbox"), { recursive: true });
    writeFileSync(join(cloud, ".ipc-token"), "x");
    writeFileSync(join(cloud, "inbox", "photo.txt"), "from a customer");
    const club = (files: string) => ({
      [CLUB]: { session: "owner", name: "Studio", files },
    });
    const send = (file: string) =>
      owner.say("reply", { chat_id: CLUB, text: "", files: [file] });

    wa.route(club(wa.root));
    const holder = await wa.join("holder");
    const owner = await wa.join("owner");
    expect(await send(join(cloud, "inbox", "photo.txt"))).toContain(
      "never sent",
    );
    expect(await send(secret)).toContain("sent");
    wa.route(club(share));
    expect(await send(secret)).toContain("can only come from");

    // It asks for nothing, so all it knows is what it read when it was told.
    const quiet = await wa.join();
    const second = join(wa.root, "elsewhere", "second.json");
    writeFileSync(second, JSON.stringify({ version: 1, routes: {} }));
    const stray = await OlderSession.join(wa.dir, { routes: second });
    stray.leave();
    rmSync(wa.routesFile);
    await settle();

    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: { conversation: "for the studio only" },
    });
    await until(() => !!owner.noteFor(id));
    await settle();
    expect(holder.noteFor(id)).toBeUndefined();
    for (const args of [{}, { chat: CLUB }])
      expect(await holder.say("catch_up", args)).toContain("belongs to Studio");
    expect(await holder.say("unreplied")).not.toContain("studio only");
    expect(await send(secret)).toContain("can only come from");
    expect(await send(join(share, "cut.txt"))).toContain("sent");

    // Two files that disagree: nobody's, rather than either's.
    writeFileSync(
      second,
      JSON.stringify({
        version: 1,
        routes: { [CLUB]: { session: "holder", name: "Desk" } },
      }),
    );
    const between = nextId();
    await wa.arrives({
      key: inGroup(CLUB, between),
      message: { conversation: "whose now?" },
    });
    await until(() => wa.logged().some((l) => l.id === between));
    await settle();
    expect([holder, owner].filter((s) => s.noteFor(between))).toEqual([]);

    // The connection moves to one that never looked while the file was there.
    await owner.stop();
    await holder.stop();
    await until(() => quiet.stderr.includes("won the singleton lock"), 20000);
    await wa.movedTo(quiet);
    expect(await quiet.say("catch_up")).toContain("belongs to Studio / Desk");
  }, 60000);
});

describe("a connection held by a session without the variables", () => {
  const wa = new SharedConnection(access);
  let plain: Session;
  afterAll(() => wa.end(), 30000);

  test("is as it was before until a session that has them joins, and then holds to them", async () => {
    wa.route({ [CLUB]: { session: "owner", name: "Studio" } });
    plain = await wa.join();
    expect(plain.instructions).not.toContain("belong to one session");
    const before = nextId();
    await wa.arrives({
      key: inGroup(CLUB, before),
      message: { conversation: "before" },
    });
    await until(() => !!plain.noteFor(before));

    const second = await wa.join(); // connected before the file is known
    const owner = await wa.join("owner");
    expect(owner.instructions).toContain("belong to one session");
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: { conversation: "after" },
    });
    await until(() => !!owner.noteFor(id));
    await settle();
    expect(!!plain.noteFor(id)).toBe(false);
    expect(!!second.noteFor(id)).toBe(false);
    expect(await plain.say("unreplied")).toContain("belongs to Studio");
    expect(await second.say("unreplied")).toContain("belongs to Studio");
    // The count added to other tools' answers is each process's own.
    expect(await second.say("list_groups")).not.toContain("waiting — call");
  }, 60000);
});

describe("a routes file that has never been readable", () => {
  const wa = new SharedConnection(access);
  afterAll(() => wa.end(), 30000);

  test("holds every group back until it is, and no other chat", async () => {
    const session = await wa.join("owner");
    const held = nextId();
    const dm = nextId();
    await wa.arrives({
      key: inGroup(CLUB, held),
      message: { conversation: "whose am I?" },
    });
    await wa.arrives({
      key: { remoteJid: PAT, fromMe: false, id: dm },
      message: { conversation: "direct" },
    });
    await until(() => !!session.noteFor(dm));
    await settle();
    expect(session.noteFor(held)).toBeUndefined();
    const text = await session.say("unreplied");
    expect(text).toContain("direct");
    expect(text).toContain("cannot be read right now");
    expect(text).not.toContain("whose am I?");
    expect(
      await session.say("reply", {
        chat_id: CLUB,
        text: "",
        files: [wa.dir + "/access.json"],
      }),
    ).toContain("refusing");

    wa.route({ [CLUB]: { session: "owner", name: "Studio" } });
    expect(await session.say("unreplied")).toContain("whose am I?");
    const next = nextId();
    await wa.arrives({
      key: inGroup(CLUB, next),
      message: { conversation: "now?" },
    });
    await until(() => !!session.noteFor(next));
  }, 60000);
});

describe("a connection held by an older version", () => {
  test("is not asked for what it cannot hold back", async () => {
    const wa = new SharedConnection(access);
    const token = "e".repeat(64);
    writeFileSync(join(wa.dir, ".ipc-token"), token + "\n", { mode: 0o600 });
    writeFileSync(
      join(wa.dir, ".server.lock"),
      `${process.pid}\n${ownStartTime()}\n\n`,
    );
    const note = (chat_id: string, message_id: string) => ({
      method: "notifications/claude/channel",
      params: { content: message_id, meta: { chat_id, message_id } },
    });
    wa.route({ [CLUB]: { session: "owner", name: "Studio" } });
    // It hands everything to everybody, so the session decides for itself.
    const primary = await startFakePrimary(wa.dir, token, [
      note(CLUB, "TIED"),
      note(PAT, "DIRECT"),
    ]);
    // Not wa.join: there is no fake WhatsApp connection behind this one.
    const other = await wa.joinExisting("other");
    try {
      await until(() => !!other.noteFor("DIRECT"));
      expect(other.noteFor("TIED")).toBeUndefined();
      for (const tool of ["catch_up", "unreplied", "wait_for_messages"])
        expect(await other.say(tool)).toContain("older version");
      expect(
        await other.say("download_attachment", { file_id: "TIED" }),
      ).toContain("older version");
      expect(
        await other.say("reply", { chat_id: CLUB, text: "x", files: ["/a"] }),
      ).toContain("older version");
      expect(await other.say("group_roster", { chat_id: CLUB })).toContain(
        "older version",
      );
      for (const chat_id of [CLUB, PAT])
        expect(
          await other.say("reply", { chat_id, text: "x", reply_to: "TIED" }),
        ).toContain("reply_to cannot be checked");
      expect(await other.say("reply", { chat_id: CLUB, text: "x" })).toBe(
        "relayed:reply",
      );
      expect(
        await other.say("reply", { chat_id: PAT, text: "x", files: ["/a"] }),
      ).toBe("relayed:reply");
      wa.route({});
      expect(await other.say("catch_up")).toBe("relayed:catch_up");
    } finally {
      primary.close();
      await wa.end();
    }
  }, 60000);
});

describe("without the variables", () => {
  const wa = new SharedConnection(access);
  afterAll(() => wa.end(), 30000);

  test("every session is handed every group, and reads it", async () => {
    const one = await wa.join();
    const two = await wa.join();
    const id = nextId();
    await wa.arrives({
      key: inGroup(CLUB, id),
      message: { conversation: "for all" },
    });
    await until(() => !!one.noteFor(id) && !!two.noteFor(id));
    for (const session of [one, two]) {
      expect(session.instructions).not.toContain("belong to one session");
      expect(await session.say("unreplied")).toContain("for all");
      const status = await session.call("status");
      expect(textOf(status)).not.toContain("belongs to");
    }
  }, 60000);

  // The owner's own chat, which another session handles and which is not here.
  // "typing…" stays up there until it is, as it did before there were routes.
  test("typing is left alone when nobody was handed a message", async () => {
    const alone = new SharedConnection(access);
    try {
      const session = await alone.join(undefined, {
        WHATSAPP_SELF_CHAT_SESSION: "nora",
        WHATSAPP_TYPING_MAX_MINUTES: "5",
      });
      const id = nextId();
      const own = `${OWN_PHONE.split("@")[0]}@s.whatsapp.net`;
      await alone.arrives({
        key: { remoteJid: own, fromMe: true, id },
        message: { conversation: "note" },
      });
      await until(() => alone.logged().some((l) => l.id === id));
      await settle();
      expect(session.noteFor(id)).toBeUndefined();
      const shown = alone.sent().flatMap((s) => s.content.presence ?? []);
      expect(shown.length).toBeGreaterThan(0);
      expect(shown).not.toContain("paused");
    } finally {
      await alone.end();
    }
  }, 60000);

  // The shared .env is loaded by every session: an id in it would make each of
  // them the owner.
  test("an id in the shared .env is nobody's id", async () => {
    const shared = new SharedConnection(access);
    try {
      writeFileSync(
        join(shared.dir, ".env"),
        `WHATSAPP_SESSION_ID=owner\nWHATSAPP_ROUTES_FILE=${shared.routesFile}\n`,
      );
      shared.route({ [CLUB]: { session: "owner", name: "Studio" } });
      const session = await shared.join();
      const id = nextId();
      await shared.arrives({
        key: inGroup(CLUB, id),
        message: { conversation: "not yours" },
      });
      await until(() => shared.logged().some((l) => l.id === id));
      await settle();
      expect(session.noteFor(id)).toBeUndefined();
    } finally {
      await shared.end();
    }
  }, 60000);
});

// What a voter's phone does (see lib/polls.test.ts).
function sealVote(
  picked: string[],
  pollId: string,
  creator: string,
  voter: string,
  secret: string,
) {
  const sign = Buffer.concat([
    Buffer.from(pollId),
    Buffer.from(creator),
    Buffer.from(voter),
    Buffer.from("Poll Vote"),
    new Uint8Array([1]),
  ]);
  const key = hmacSign(
    sign,
    hmacSign(Buffer.from(secret, "base64"), new Uint8Array(32)),
  );
  const iv = randomBytes(12);
  const plain = proto.Message.PollVoteMessage.encode({
    selectedOptions: picked.map(optionHash),
  }).finish();
  return {
    encPayload: Buffer.from(
      aesEncryptGCM(plain, key, iv, Buffer.from(`${pollId}\u0000${voter}`)),
    ),
    encIv: iv,
  };
}
