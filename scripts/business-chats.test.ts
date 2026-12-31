import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ownStartTime, startFakePrimary } from "./ipc-test-helpers";
import { OWN_LID, OWN_PHONE, pause, until } from "./self-chat-fixture";
import {
  sealVote,
  SharedConnection,
  type Session,
} from "./shared-connection-fixture";

// A first message to a business that is not on the allowlist, end to end: real
// server.ts processes on one state directory, sharing one (fake) connection.
// "ann" writes to the shop, "desk" is the default session, "bob" is one more,
// and the one that holds the connection is none of them.

const shop = (n: number) => `1555000${3000 + n}@s.whatsapp.net`;
const SHOP = shop(0);
const SHOP_LID = "333000333000@lid";
const MUM = "15550002222@s.whatsapp.net"; // allowlisted
const PRIVATE = "15550004444@s.whatsapp.net"; // on WhatsApp, no profile
const NOBODY = "15550005555@s.whatsapp.net"; // not on WhatsApp
const MIXED_UP = "15550006666@s.whatsapp.net"; // answered as another number
const BROKEN = "15550007777@s.whatsapp.net"; // the line drops
const SLOW = "15550008888@s.whatsapp.net"; // a business, answered late
const POLL_SECRET = Buffer.alloc(32, 7).toString("base64");

const business = (number: string, more: object = {}) => ({
  found: [{ jid: number, exists: true }],
  profile: { wid: number, category: "Bar", description: "Drinks" },
  ...more,
});
const numbers = {
  ...Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => [shop(i), business(shop(i))]),
  ),
  [PRIVATE]: { found: [{ jid: PRIVATE, exists: true }] },
  [NOBODY]: { found: [] },
  [MIXED_UP]: { ...business(MIXED_UP), profile: business(SHOP).profile },
  [BROKEN]: { fails: true },
  [SLOW]: business(SLOW, { slow: 1000 }),
  [SHOP_LID]: { pn: SHOP },
};

const env = {
  WHATSAPP_SELF_CHAT_SESSION: "desk",
  WHATSAPP_READ_RECEIPTS: "1",
};
const settle = () => pause(500);
let n = 0;
const nextId = () => `BMSG${++n}`;

class Shared extends SharedConnection {
  constructor(access: Record<string, unknown> = {}) {
    super(access);
    this.whatsAppSays(numbers);
  }
  access = () =>
    JSON.parse(readFileSync(join(this.dir, "access.json"), "utf8"));
  setAccess(change: Record<string, unknown>): void {
    const path = join(this.dir, "access.json");
    writeFileSync(`${path}.t`, JSON.stringify({ ...this.access(), ...change }));
    renameSync(`${path}.t`, path);
  }
  allow = (perDay = 5) =>
    this.setAccess({ businessFirstMessage: { enabled: true, perDay } });
  list = () =>
    JSON.parse(readFileSync(join(this.dir, ".business-chats.json"), "utf8"));
  /** What reached WhatsApp for this number, and what it was asked about it. */
  to = (jid: string) =>
    this.sent().filter((s) => s.jid === jid && !s.content.lookup);
  lookups = (jid: string) =>
    this.sent().filter((s) => s.jid === jid && s.content.lookup);
  diag = () => readFileSync(join(this.dir, "diag.log"), "utf8");
  async comes(
    chat: string,
    text: string,
    more: Record<string, unknown> = {},
  ): Promise<string> {
    const id = nextId();
    await this.arrives({
      key: { remoteJid: chat, fromMe: false, id },
      pushName: "The Shop",
      message: { conversation: text },
      ...more,
    });
    return id;
  }
}

describe("sessions with names, and a default one", () => {
  const wa = new Shared({
    allowFrom: [OWN_PHONE, MUM],
    ackReaction: "👀",
    // Long texts go as a file to everybody else.
    docModeThreshold: 60,
  });
  // One that was sent to this shop while it was still on the allowlist.
  writeFileSync(
    join(wa.dir, "polls.json"),
    JSON.stringify([
      {
        id: "OLDPOLL",
        chat_id: SHOP,
        question: "Which day?",
        options: ["A", "B"],
        multiple: false,
        secret: POLL_SECRET,
        ts: Date.now(),
        votes: {},
      },
    ]),
  );
  let holder: Session;
  let desk: Session;
  let ann: Session;
  let bob: Session;
  const joinAnn = () =>
    wa.join("ann-id", {
      ...env,
      WHATSAPP_SESSION_NAME: "ann",
      WHATSAPP_PERMISSION_HOLD_MS: "100",
    });
  const got = async (id: string) => {
    await settle();
    return Object.entries({ holder, desk, ann, bob })
      .filter(([, s]) => s.noteFor(id))
      .map(([name]) => name);
  };
  const text = (chat_id: string, more: object = {}) => ({
    chat_id,
    text: "A table for two?",
    ...more,
  });

  beforeAll(async () => {
    wa.route({});
    holder = await wa.join(undefined, env);
    [desk, ann, bob] = await Promise.all([
      wa.join("desk-id", { ...env, WHATSAPP_SESSION_NAME: "desk" }),
      joinAnn(),
      wa.join("bob-id", { ...env, WHATSAPP_SESSION_NAME: "bob" }),
    ]);
  }, 60000);
  afterAll(() => wa.end(), 30000);

  test("off, a business is refused like anybody, and WhatsApp is not asked", async () => {
    for (const setting of [
      undefined,
      true,
      { enabled: false, perDay: 5 },
      { enabled: true, perDay: "many" },
    ]) {
      wa.setAccess({ businessFirstMessage: setting });
      expect(await ann.say("reply", text(SHOP))).toBe(
        `reply failed: chat ${SHOP} is not allowlisted — add via /whatsapp-channel:access`,
      );
    }
    expect(wa.sent()).toEqual([]);
    expect(existsSync(join(wa.dir, ".business-chats.json"))).toBe(false);
  }, 20000);

  test("on, whatever is not a business stays refused, with the reason", async () => {
    wa.allow();
    for (const [chat, why] of [
      [PRIVATE, "no business profile"],
      [NOBODY, "not on WhatsApp"],
      [MIXED_UP, "another number"],
      [BROKEN, "the check failed"],
      ["444000444000@lid", "not a phone number"],
      ["120363000000000009@g.us", "not a phone number"],
      ["status@broadcast", "not a phone number"],
      [SHOP.split("@")[0]!, "not a phone number"],
      ["constructor", "not a phone number"],
    ])
      expect(await ann.say("reply", text(chat!))).toContain(why!);
    // Taken off the allowlist by hand, it is still not a business.
    wa.setAccess({ allowFrom: [MUM] });
    for (const own of [OWN_PHONE, OWN_LID])
      expect(await ann.say("reply", text(own))).toContain("your own number");
    wa.setAccess({ allowFrom: [OWN_PHONE, MUM] });
    expect(wa.sent().filter((s) => !s.content.lookup)).toEqual([]);
    expect(wa.list().chats).toEqual({});
    expect(wa.diag()).toContain(
      "first message to •••••4444 refused: WhatsApp has no business profile for it",
    );
    expect(wa.diag()).not.toContain("15550004444");
  }, 30000);

  test("only text goes as a first message", async () => {
    wa.allow();
    const file = join(wa.root, "menu.txt");
    writeFileSync(file, "x");
    for (const [more, why] of [
      [{ files: [file] }, "no files"],
      [{ mentions: ["all"] }, "no mentions"],
      [{ reply_to: "X" }, "nothing to quote"],
      [{ text: "  " }, "no text"],
    ] as const)
      expect(await ann.say("reply", text(SHOP, more))).toContain(why);
    expect(wa.lookups(SHOP)).toEqual([]);
    expect(wa.to(SHOP)).toEqual([]);
  }, 20000);

  test("the first text goes out, as text however long, and is written down", async () => {
    wa.allow();
    const long = "Hello, do you have a table for two tonight? ".repeat(4);
    expect(await ann.say("reply", text(SHOP, { text: long }))).toContain(
      "sent (id:",
    );
    expect(wa.to(SHOP).map((s) => s.content)).toEqual([{ text: long }]);
    expect(wa.list().chats).toEqual({
      [SHOP]: {
        session: "ann-id",
        name: "ann",
        category: "Bar",
        openedAt: expect.any(Number),
        wroteAt: expect.any(Number),
      },
    });
    const mode = statSync(join(wa.dir, ".business-chats.json")).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(wa.access().allowFrom).toEqual([OWN_PHONE, MUM]);
    expect(wa.diag()).toMatch(
      /first message to •••••3000 allowed: a business \(Bar\), for ann; 4 of 5 left/,
    );
    expect(wa.diag()).not.toContain(SHOP.split("@")[0]);
    // It is asked about once, not with every message.
    await ann.say("reply", text(SHOP));
    expect(wa.lookups(SHOP)).toHaveLength(2);
    expect(await ann.say("status")).toContain(
      "Business this session wrote to, open until",
    );
    expect(await bob.say("status")).not.toContain(SHOP);
  }, 20000);

  test("its answer goes to that session alone; the default one is told a number", async () => {
    const id = await wa.comes(SHOP_LID, "shopwords: at eight?");
    expect(await got(id)).toEqual(["ann"]);
    expect(ann.noteFor(id).params.meta.business).toBe("true");
    for (const s of [desk, bob, holder])
      for (const tool of ["catch_up", "unreplied", "status"])
        expect(await s.say(tool)).not.toContain("shopwords");
    expect(await desk.say("unreplied")).toMatch(/belongs to ann\. 1 waiting/);
    expect(await bob.say("unreplied")).toBe("No unreplied messages.");
    for (const s of [desk, bob])
      expect(await s.say("catch_up", { chat: SHOP_LID })).not.toContain(
        "shopwords",
      );
    expect(await ann.say("catch_up", { chat: SHOP_LID })).toContain(
      "shopwords",
    );
    // With the tag it had when it came.
    for (const tool of ["catch_up", "unreplied"])
      expect(await ann.say(tool, { chat: SHOP_LID })).toContain(
        "The Shop (business)",
      );
    // To the number that was checked, whichever id it was asked for by.
    const before = wa.to(SHOP).length;
    await ann.say("reply", text(SHOP_LID, { reply_to: id }));
    expect(wa.to(SHOP)).toHaveLength(before + 1);
    expect(wa.to(SHOP_LID)).toEqual([]);
    expect(wa.logged().find((l) => l.id === id).replied).toBe(true);
  }, 30000);

  test("a list that is damaged or gone shows its messages to nobody else", async () => {
    const path = join(wa.dir, ".business-chats.json");
    const good = readFileSync(path, "utf8");
    for (const bad of [
      "{ not json",
      good.replace('"version": 1', '"version": 2'),
      null,
    ]) {
      if (bad === null) rmSync(path);
      else writeFileSync(path, bad);
      for (const s of [desk, bob, holder])
        for (const [tool, args] of [
          ["catch_up", { chat: SHOP_LID }],
          ["catch_up", { chat: SHOP }],
          ["unreplied", {}],
        ] as const)
          expect(await s.say(tool, args)).not.toContain("shopwords");
      expect(await ann.say("catch_up", { chat: SHOP_LID })).toContain(
        "shopwords",
      );
    }
    writeFileSync(path, good, { mode: 0o600 });
  }, 30000);

  test("a stranger is dropped as before, business or not", async () => {
    for (const chat of [PRIVATE, shop(9)]) {
      const id = await wa.comes(chat, "buy this");
      expect(await got(id)).toEqual([]);
      expect(wa.logged().some((l) => l.id === id)).toBe(false);
    }
  }, 20000);

  test("another session cannot write to it, nor learn whose it is", async () => {
    const before = wa.to(SHOP).length;
    expect(await desk.say("reply", text(SHOP))).toContain("belongs to ann");
    const said = await bob.say("reply", text(SHOP));
    expect(said).toContain("another session is already writing with it");
    expect(said).not.toMatch(/\bann\b/);
    expect(wa.to(SHOP)).toHaveLength(before);
  }, 20000);

  test("nothing but text goes to it later either", async () => {
    const id = await wa.comes(SHOP, "here is our menu");
    await got(id);
    const before = wa.to(SHOP).length;
    const file = join(wa.root, "menu.txt");
    expect(await ann.say("reply", text(SHOP, { files: [file] }))).toContain(
      "no files",
    );
    for (const [tool, args] of [
      ["react", { message_id: id, emoji: "👍" }],
      ["edit_message", { message_id: "X", text: "y" }],
      ["mark_read", { message_id: id }],
      ["set_presence", { state: "composing" }],
      ["send_poll", { question: "Which?", options: ["A", "B"] }],
    ] as const)
      expect(await ann.say(tool, { chat_id: SHOP, ...args })).toContain(
        "only a text can be sent to it",
      );
    expect(wa.to(SHOP)).toHaveLength(before);
  }, 20000);

  describe("it has no rights", () => {
    test("/new is a text like any other, and nothing is sent back", async () => {
      const before = wa.sent().length;
      const id = await wa.comes(SHOP, "/new");
      expect(await got(id)).toEqual(["ann"]);
      expect(ann.noteFor(id).params.content).toBe("/new");
      expect(ann.noteFor(id).params.meta.user_id).toBe(SHOP);
      // No "context cleared", no 👀, no "typing…", no blue ticks.
      expect(wa.sent()).toHaveLength(before);
    }, 20000);

    test("it cannot answer a permission question, in words or by a reaction", async () => {
      ann.send({
        jsonrpc: "2.0",
        method: "notifications/claude/channel/permission_request",
        params: {
          request_id: "abcde",
          tool_name: "Bash",
          description: "Delete it",
          input_preview: JSON.stringify({ command: "rm x" }),
        },
      });
      const card = () =>
        wa.sent().find((s) => s.content.text?.includes("[abcde]"));
      await until(() => !!card());
      expect(card().jid).toBe(OWN_PHONE);
      const id = await wa.comes(SHOP, "yes abcde");
      for (const remoteJid of [SHOP, SHOP_LID])
        await holder.control("/reaction", [
          {
            key: { remoteJid: OWN_PHONE, fromMe: true, id: card().id },
            reaction: {
              text: "👍",
              key: { remoteJid, fromMe: false, id: nextId() },
            },
          },
        ]);
      expect(await got(id)).toEqual(["ann"]);
      const answered = () =>
        ann.notifications.filter(
          (m) => m.method === "notifications/claude/channel/permission",
        );
      expect(answered()).toEqual([]);
      // The same words from the owner do.
      await wa.arrives({
        key: { remoteJid: OWN_LID, fromMe: true, id: nextId() },
        message: { conversation: "no abcde" },
      });
      await until(() => answered().length === 1);
    }, 30000);

    test("as the owner put down by hand it is still asked nothing", async () => {
      const owner = wa.access().owner;
      wa.setAccess({ owner: SHOP });
      const before = wa.to(SHOP).length;
      ann.send({
        jsonrpc: "2.0",
        method: "notifications/claude/channel/permission_request",
        params: {
          request_id: "fghij",
          tool_name: "Bash",
          description: "Delete it",
          input_preview: "{}",
        },
      });
      await until(() =>
        wa.sent().some((s) => s.content.text?.includes("[fghij]")),
      );
      expect(wa.to(SHOP)).toHaveLength(before);
      wa.setAccess({ owner });
    }, 20000);

    test("a card it was sent while it was the owner is dead once it is off the allowlist", async () => {
      const { owner } = wa.access();
      wa.setAccess({ allowFrom: [OWN_PHONE, MUM, SHOP], owner: SHOP });
      ann.send({
        jsonrpc: "2.0",
        method: "notifications/claude/channel/permission_request",
        params: {
          request_id: "kmnop",
          tool_name: "Bash",
          description: "Delete it",
          input_preview: "{}",
        },
      });
      const card = () =>
        wa.to(SHOP).find((s) => s.content.text?.includes("[kmnop]"));
      await until(() => !!card());
      wa.setAccess({ allowFrom: [OWN_PHONE, MUM], owner });
      const id = await wa.comes(SHOP, "yes kmnop");
      await holder.control("/reaction", [
        {
          key: { remoteJid: SHOP, fromMe: true, id: card().id },
          reaction: {
            text: "👍",
            key: { remoteJid: SHOP, fromMe: false, id: nextId() },
          },
        },
      ]);
      expect(await got(id)).toEqual(["ann"]);
      expect(
        ann.notifications.filter(
          (m) =>
            m.method === "notifications/claude/channel/permission" &&
            m.params.request_id === "kmnop",
        ),
      ).toEqual([]);
    }, 20000);

    test("its vote on an old poll is not counted", async () => {
      const id = nextId();
      const vote = {
        pollUpdateMessage: {
          pollCreationMessageKey: {
            id: "OLDPOLL",
            remoteJid: SHOP,
            fromMe: true,
          },
          vote: sealVote(["B"], "OLDPOLL", OWN_PHONE, SHOP, POLL_SECRET),
        },
      };
      const comes = (msgId: string) =>
        wa.arrives({
          key: { remoteJid: SHOP, fromMe: false, id: msgId },
          message: vote,
        });
      await comes(id);
      expect(await got(id)).toEqual([]);
      expect(wa.logged().some((l) => l.id === id)).toBe(false);
      // On the allowlist it is: the vote itself was good.
      wa.setAccess({ allowFrom: [OWN_PHONE, MUM, SHOP] });
      const counted = nextId();
      await comes(counted);
      await until(() => wa.logged().some((l) => l.id === counted));
      wa.setAccess({ allowFrom: [OWN_PHONE, MUM] });
    }, 20000);

    test("with pairing open it is offered no code, and a stranger still is", async () => {
      wa.setAccess({ dmPolicy: "pairing" });
      const before = wa.to(SHOP).length;
      expect(await got(await wa.comes(SHOP, "hello"))).toEqual(["ann"]);
      expect(wa.to(SHOP)).toHaveLength(before);
      expect(wa.access().pending).toEqual({});
      await wa.comes(PRIVATE, "hello");
      await until(() => wa.to(PRIVATE).length === 1);
      expect(wa.to(PRIVATE)[0].content.text).toContain("Pairing required");
      wa.setAccess({ dmPolicy: "allowlist", pending: {} });
    }, 20000);
  });

  test("with direct messages switched off, nothing goes either way", async () => {
    wa.setAccess({ dmPolicy: "disabled" });
    const before = wa.to(SHOP).length;
    expect(await got(await wa.comes(SHOP, "hello"))).toEqual([]);
    for (const chat of [SHOP, shop(1)])
      expect(await ann.say("reply", text(chat))).toContain(
        "direct messages are switched off",
      );
    expect(await ann.say("status")).not.toContain("this session wrote to");
    expect(wa.to(SHOP)).toHaveLength(before);
    wa.setAccess({ dmPolicy: "allowlist" });
  }, 20000);

  test("the user can give the chat to another session for a time", async () => {
    const chats = {
      [SHOP]: {
        session: "bob-id",
        name: "Bob",
        from: Date.now(),
        until: Date.now() + 60 * 60_000,
      },
    };
    wa.writeRoutes(JSON.stringify({ version: 1, routes: {}, chats }));
    await settle();
    expect(await got(await wa.comes(SHOP, "for bob"))).toEqual(["bob"]);
    expect(await bob.say("reply", text(SHOP))).toContain("sent (id:");
    expect(await ann.say("reply", text(SHOP))).toContain("another session");
    wa.route({});
    expect(await got(await wa.comes(SHOP, "for ann"))).toEqual(["ann"]);
  }, 30000);

  test("with its session gone it waits, and is told to that one alone when it is back", async () => {
    await ann.stop();
    const id = await wa.comes(SHOP, "latewords: still coming?");
    await until(() => wa.logged().some((l) => l.id === id));
    await settle();
    expect([holder, desk, bob].map((s) => !!s.noteFor(id))).toEqual([
      false,
      false,
      false,
    ]);
    const waits = () => desk.say("unreplied");
    expect(await waits()).toMatch(/belongs to ann.* waiting/);
    expect(await waits()).not.toContain("latewords");
    ann = await joinAnn();
    const notices = (s: Session) =>
      s
        .notes()
        .filter(
          (m) =>
            String(m.params.meta.message_id).startsWith("waiting-") &&
            m.params.meta.chat_id === SHOP,
        );
    await until(() => notices(ann).length === 1, 30000);
    expect([holder, desk, bob].flatMap(notices)).toEqual([]);
    expect(await ann.say("unreplied")).toContain("latewords");
  }, 60000);

  test("switched off again, its words are dropped and what came before stays its session's", async () => {
    wa.setAccess({ businessFirstMessage: { enabled: false, perDay: 5 } });
    const before = wa.to(SHOP).length;
    const id = await wa.comes(SHOP, "anyone?");
    expect(await got(id)).toEqual([]);
    expect(await ann.say("reply", text(SHOP))).toContain("not allowlisted");
    expect(wa.to(SHOP)).toHaveLength(before);
    expect(await desk.say("unreplied")).not.toContain("latewords");
    // Nor is it asked to pair: it never asked for anything.
    wa.setAccess({ dmPolicy: "pairing" });
    expect(await got(await wa.comes(SHOP, "hello?"))).toEqual([]);
    expect(wa.to(SHOP)).toHaveLength(before);
    expect(wa.access().pending).toEqual({});
    wa.setAccess({ dmPolicy: "allowlist" });
    wa.allow();
  }, 20000);

  test("switched off while WhatsApp is being asked, nothing is sent", async () => {
    for (const off of [
      { businessFirstMessage: { enabled: false } },
      { dmPolicy: "disabled" },
    ]) {
      wa.setAccess({ dmPolicy: "allowlist" });
      wa.allow();
      const asked = wa.lookups(SLOW).length;
      const said = ann.say("reply", text(SLOW));
      await until(() => wa.lookups(SLOW).length === asked + 2);
      wa.setAccess(off);
      expect(await said).toContain("switched off just now");
    }
    expect(wa.to(SLOW)).toEqual([]);
    wa.setAccess({ dmPolicy: "allowlist" });
    wa.allow();
  }, 20000);

  test("on the allowlist it is a contact like any other", async () => {
    wa.setAccess({ allowFrom: [OWN_PHONE, MUM, SHOP] });
    const id = await wa.comes(SHOP, "now a contact");
    expect(await got(id)).toEqual(["desk"]);
    expect(desk.noteFor(id).params.meta.business).toBeUndefined();
    expect(await desk.say("reply", { chat_id: SHOP, text: "hi" })).toContain(
      "sent (id:",
    );
    wa.setAccess({ allowFrom: [OWN_PHONE, MUM] });
  }, 20000);

  test("the limit counts over sessions, also for two at once", async () => {
    // One was opened so far, so this leaves two.
    wa.allow(3);
    const said = await Promise.all([
      ann.say("reply", text(shop(1))),
      bob.say("reply", text(shop(2))),
      desk.say("reply", text(shop(3))),
      bob.say("reply", text(shop(4))),
    ]);
    expect(said.filter((s) => s.includes("sent (id:"))).toHaveLength(2);
    expect(said.filter((s) => s.includes("the limit of 3 new"))).toHaveLength(
      2,
    );
    const went = [1, 2, 3, 4].filter((i) => wa.to(shop(i)).length > 0);
    expect(went).toHaveLength(2);
    // Two sessions for one shop: one of them has it.
    wa.allow(4);
    const both = await Promise.all([
      ann.say("reply", text(shop(5))),
      bob.say("reply", text(shop(5))),
    ]);
    expect(both.filter((s) => s.includes("sent (id:"))).toHaveLength(1);
    expect(wa.to(shop(5))).toHaveLength(1);
  }, 30000);

  // Last: the connection moves.
  test("a restart, or another holder of the connection, starts no new count", async () => {
    const own = wa.list().chats[SHOP].session;
    expect(own).toBe("ann-id");
    await holder.stop();
    const next = [desk, ann, bob];
    await until(
      () => next.some((s) => s.stderr.includes("won the singleton lock")),
      20000,
    );
    holder = next.find((s) => s.stderr.includes("won the singleton lock"))!;
    await wa.movedTo(holder);
    await settle();
    const lookups = wa.lookups(shop(6)).length;
    let said = "";
    const deadline = Date.now() + 20000;
    while (!said.includes("limit") && Date.now() < deadline) {
      said = await ann.say("reply", text(shop(6)));
      await pause(300);
    }
    expect(said).toContain("the limit of 4 new businesses");
    expect(wa.lookups(shop(6))).toHaveLength(lookups);
    const id = await wa.comes(SHOP, "hello again");
    await until(() => !!ann.noteFor(id));
    expect(next.map((s) => !!s.noteFor(id))).toEqual([false, true, false]);
  }, 60000);
});

describe("sessions without names or a routes file", () => {
  test("they share what one of them wrote to, and a named one is not among them", async () => {
    const wa = new Shared();
    try {
      wa.allow();
      const one = await wa.join();
      const two = await wa.join();
      const named = await wa.join(undefined, { WHATSAPP_SESSION_NAME: "bob" });
      expect(
        await one.say("reply", { chat_id: SHOP, text: "A table?" }),
      ).toContain("sent (id:");
      const id = await wa.comes(SHOP, "at eight");
      await until(() => !!one.noteFor(id) && !!two.noteFor(id));
      await settle();
      expect(named.noteFor(id)).toBeUndefined();
      expect(await named.say("unreplied")).toContain("1 waiting");
      await one.say("reply", { chat_id: SHOP, text: "Good" });
      expect(wa.logged().find((l) => l.id === id).replied).toBe(true);
    } finally {
      await wa.end();
    }
  }, 60000);

  test("a session that works down a list has few numbers looked up", async () => {
    const wa = new Shared();
    try {
      wa.allow(1);
      const one = await wa.join();
      for (let i = 0; i < 4; i++)
        expect(
          await one.say("reply", { chat_id: PRIVATE, text: "hi" }),
        ).toContain("no business profile");
      expect(await one.say("reply", { chat_id: SHOP, text: "hi" })).toContain(
        "no more than 4 numbers",
      );
      expect(wa.lookups(SHOP)).toEqual([]);
    } finally {
      await wa.end();
    }
  }, 40000);
});

describe("what an earlier run left", () => {
  const DAY = 24 * 60 * 60_000;
  const start = async (wroteAt: number) => {
    const wa = new Shared();
    // Nothing but this file knows whose number the @lid is.
    wa.whatsAppSays({});
    wa.allow();
    writeFileSync(
      join(wa.dir, "lid-map.json"),
      JSON.stringify({ [SHOP_LID]: SHOP }),
    );
    writeFileSync(
      join(wa.dir, ".business-chats.json"),
      JSON.stringify({
        version: 1,
        chats: {
          [SHOP]: {
            session: "",
            name: "one",
            category: "Bar",
            openedAt: wroteAt,
            wroteAt,
          },
        },
        opened: [],
        lookups: [],
      }),
    );
    const one = await wa.join(undefined, { WHATSAPP_CACHE_CONTACTS: "0" });
    return { wa, one };
  };

  test("an answer after days still finds its session", async () => {
    const { wa, one } = await start(Date.now() - 13 * DAY);
    try {
      const id = await wa.comes(SHOP_LID, "sorry, we were closed");
      await until(() => !!one.noteFor(id));
    } finally {
      await wa.end();
    }
  }, 40000);

  test("after 14 days it is a stranger again", async () => {
    const { wa, one } = await start(Date.now() - 15 * DAY);
    try {
      const id = await wa.comes(SHOP_LID, "hello?");
      await settle();
      expect(one.noteFor(id)).toBeUndefined();
      expect(wa.logged()).toEqual([]);
      // Not a business any more either: asked about again, like a first one.
      expect(
        await one.say("reply", { chat_id: SHOP, text: "hello" }),
      ).toContain("not on WhatsApp");
    } finally {
      await wa.end();
    }
  }, 40000);
});

test("with the list deleted before a start, the log still says whose they are", async () => {
  const wa = new Shared();
  try {
    writeFileSync(
      join(wa.dir, "messages.jsonl"),
      JSON.stringify({
        id: "OLD",
        chat_id: SHOP,
        user: "The Shop",
        user_id: SHOP,
        text: "oldwords",
        ts: new Date().toISOString(),
        replied: false,
        direction: "in",
        business: { session: "ann-id", name: "ann", openedAt: Date.now() - 9 },
      }) + "\n",
    );
    const one = await wa.join();
    expect(await one.say("unreplied")).toMatch(/belongs to ann.* 1 waiting/);
    expect(await one.say("catch_up", { chat: SHOP })).not.toContain("oldwords");
  } finally {
    await wa.end();
  }
}, 40000);

test("beside an older holder of the connection, nothing is read once such a chat exists", async () => {
  const wa = new Shared();
  const token = "e".repeat(64);
  writeFileSync(join(wa.dir, ".ipc-token"), token + "\n", { mode: 0o600 });
  writeFileSync(
    join(wa.dir, ".server.lock"),
    `${process.pid}\n${ownStartTime()}\n\n`,
  );
  const primary = await startFakePrimary(wa.dir, token);
  try {
    const one = await wa.joinExisting("");
    expect(await one.say("catch_up")).toContain("relayed:catch_up");
    writeFileSync(
      join(wa.dir, ".business-chats.json"),
      JSON.stringify({
        version: 1,
        chats: {
          [SHOP]: {
            session: "ann-id",
            name: "ann",
            category: "",
            openedAt: Date.now(),
            wroteAt: Date.now(),
          },
        },
        opened: [],
        lookups: [],
      }),
    );
    for (const tool of ["catch_up", "unreplied", "wait_for_messages"])
      expect(await one.say(tool)).toContain("older version");
    expect(
      await one.say("reply", { chat_id: MUM, text: "x", reply_to: "Y" }),
    ).toContain("older version");
    expect(await one.say("reply", { chat_id: MUM, text: "x" })).toContain(
      "relayed:reply",
    );
  } finally {
    await wa.end();
    primary.close();
  }
}, 40000);

test("static mode refuses, and says why", async () => {
  const wa = new Shared({
    businessFirstMessage: { enabled: true, perDay: 5 },
  });
  try {
    const one = await wa.join(undefined, { WHATSAPP_ACCESS_MODE: "static" });
    expect(await one.say("reply", { chat_id: SHOP, text: "hi" })).toContain(
      "static mode",
    );
    expect(wa.sent()).toEqual([]);
  } finally {
    await wa.end();
  }
}, 60000);
