import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askWhetherBusiness,
  BusinessChats,
  isNumber,
  KEPT_MS,
  LIVE_MS,
  LOOKUPS_PER_CHAT,
  markedChats,
  parseBusinessSetting,
  PER_DAY_DEFAULT,
  PER_DAY_MAX,
} from "./business-chats";

const SHOP = "15550003333@s.whatsapp.net";
const OTHER = "15550004444@s.whatsapp.net";
const SHOP_LID = "333000333000@lid";
const DAY = 24 * 60 * 60_000;

describe("the setting", () => {
  test("is off unless it is exactly right", () => {
    for (const value of [
      undefined,
      null,
      true,
      "on",
      [],
      {},
      { perDay: 5 },
      { enabled: "true", perDay: 5 },
      { enabled: 1 },
      { enabled: false, perDay: 5 },
      { enabled: true, perDay: 0 },
      { enabled: true, perDay: -1 },
      { enabled: true, perDay: 2.5 },
      { enabled: true, perDay: "5" },
      { enabled: true, perDay: null },
      { enabled: true, perDay: PER_DAY_MAX + 1 },
    ])
      expect(parseBusinessSetting(value)).toBeNull();
  });
  test("has a limit of its own when none is given", () => {
    expect(parseBusinessSetting({ enabled: true })).toEqual({
      perDay: PER_DAY_DEFAULT,
    });
    expect(parseBusinessSetting({ enabled: true, perDay: 3 })).toEqual({
      perDay: 3,
    });
  });
});

test("only a phone number in its one form can be looked up", () => {
  expect(isNumber(SHOP)).toBe(true);
  for (const id of [
    SHOP_LID,
    "120363000000000001@g.us",
    "15550003333",
    "15550003333:2@s.whatsapp.net",
    "0@s.whatsapp.net",
    "status@broadcast",
    "constructor",
    "",
  ])
    expect(isNumber(id)).toBe(false);
});

describe("whether WhatsApp says it is a business", () => {
  const found = [{ jid: SHOP, exists: true }];
  const profile = { wid: SHOP, category: "Bar", description: "" };
  const keyOf = (jid: string) => (jid === SHOP_LID ? SHOP : jid);
  const ask = (
    onWhatsApp: () => unknown,
    getBusinessProfile: () => unknown,
    ms = 1000,
  ) =>
    askWhetherBusiness(
      SHOP,
      {
        onWhatsApp: async () => onWhatsApp() as any,
        getBusinessProfile: async () => getBusinessProfile(),
      },
      keyOf,
      ms,
    );
  const boom = () => {
    throw new Error("Connection Closed");
  };
  const never = () => new Promise(() => {});

  test("yes, with a profile of that very number", async () => {
    expect(
      await ask(
        () => found,
        () => profile,
      ),
    ).toEqual({ business: true, category: "Bar" });
    // One account, by its other id.
    expect(
      (
        await ask(
          () => found,
          () => ({ ...profile, wid: SHOP_LID }),
        )
      ).business,
    ).toBe(true);
    // Any one thing in it will do.
    expect(
      await ask(
        () => found,
        () => ({ wid: SHOP, website: ["https://example.com"] }),
      ),
    ).toEqual({ business: true, category: "" });
  });

  const refused: [string, () => unknown, () => unknown, string][] = [
    ["no answer", () => undefined, () => profile, "no answer"],
    ["not on WhatsApp", () => [], () => profile, "not on WhatsApp"],
    [
      "said not to exist",
      () => [{ jid: SHOP, exists: false }],
      () => profile,
      "not on WhatsApp",
    ],
    [
      "said in no clear way to exist",
      () => [{ jid: SHOP, exists: "unknown" }],
      () => profile,
      "not on WhatsApp",
    ],
    [
      "found as another number",
      () => [{ jid: OTHER, exists: true }],
      () => profile,
      "another number",
    ],
    [
      "found as more than one",
      () => [...found, { jid: OTHER, exists: true }],
      () => profile,
      "another number",
    ],
    ["a private account", () => found, () => undefined, "no business profile"],
    [
      "a profile of another number",
      () => found,
      () => ({ ...profile, wid: OTHER }),
      "another number",
    ],
    [
      "a profile of nobody",
      () => found,
      () => ({ category: "Bar" }),
      "another number",
    ],
    [
      "an empty profile",
      () => found,
      () => ({ wid: SHOP, description: " ", website: [], business_hours: {} }),
      "empty",
    ],
    ["an error at first", boom, () => profile, "Connection Closed"],
    ["an error at last", () => found, boom, "Connection Closed"],
  ];
  for (const [what, first, second, why] of refused)
    test(`no: ${what}`, async () => {
      const verdict = await ask(first, second);
      expect(verdict.business).toBe(false);
      expect((verdict as { why: string }).why).toContain(why);
    });

  test("no: no answer in time, to either question", async () => {
    for (const verdict of [
      await ask(never, () => profile, 30),
      await ask(() => found, never, 30),
    ]) {
      expect(verdict.business).toBe(false);
      expect((verdict as { why: string }).why).toContain("in time");
    }
  });
});

describe("the list", () => {
  let dir: string;
  let file: string;
  let now: number;
  let log: string[];
  const chats = () =>
    new BusinessChats(
      file,
      (line) => log.push(line),
      () => now,
    );
  const who = (session: string) => ({ session, name: "Ann", category: "Bar" });
  const two = { perDay: 2 };
  const number = (n: number) => `1555000${1000 + n}@s.whatsapp.net`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wa-business-"));
    file = join(dir, "list.json");
    now = 1_800_000_000_000;
    log = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("belongs to the session that opened it, in a file for the user alone", () => {
    expect(chats().open(SHOP, who("a"), two)).toBe("opened");
    expect(chats().live(SHOP)).toMatchObject({ session: "a", category: "Bar" });
    expect(chats().open(SHOP, who("a"), two)).toBe("known");
    expect(chats().open(SHOP, who("b"), two)).toBe("taken");
    expect(chats().live(SHOP)!.session).toBe("a");
    expect(chats().live(OTHER)).toBeUndefined();
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("the limit holds over sessions and restarts, for any 24 hours", () => {
    expect(chats().open(number(1), who("a"), two)).toBe("opened");
    now += DAY / 2;
    expect(chats().open(number(2), who("b"), two)).toBe("opened");
    expect(chats().left(two)).toBe(0);
    expect(chats().open(number(3), who("c"), two)).toBe("full");
    expect(chats().live(number(3))).toBeUndefined();
    // One that is known costs nothing.
    expect(chats().open(number(1), who("a"), two)).toBe("known");
    // The first is a day old, the second is not.
    now += DAY / 2 + 1;
    expect(chats().left(two)).toBe(1);
    expect(chats().open(number(3), who("c"), two)).toBe("opened");
    expect(chats().open(number(4), who("c"), two)).toBe("full");
  });

  test("a clock that is set back gives no place back", () => {
    chats().open(number(1), who("a"), two);
    chats().open(number(2), who("a"), two);
    now -= 3 * DAY;
    expect(chats().open(number(3), who("a"), two)).toBe("full");
    // Nor does writing the list again.
    chats().wrote(number(1));
    expect(chats().open(number(3), who("a"), two)).toBe("full");
  });

  test("whose a chat is stays known without the list, and opens nothing", () => {
    const list = chats();
    list.open(SHOP, who("a"), two);
    for (const gone of [() => writeFileSync(file, "{"), () => rmSync(file)]) {
      gone();
      expect(list.all().get(SHOP)?.session).toBe("a");
      expect(list.live(SHOP)).toBeUndefined();
    }
    // A new process has it from the log.
    const line = (session: unknown, openedAt: number, chat_id = SHOP_LID) =>
      JSON.stringify({
        chat_id,
        ts: new Date(now).toISOString(),
        business: { session, name: "x", openedAt },
      });
    const log = [
      line("b", now - 5),
      line("c", now - 9),
      line(7, now),
      '{"business":{',
      JSON.stringify({ chat_id: OTHER, text: '"business":{' }),
    ].join("\n");
    const marked = markedChats(log, (id) => (id === SHOP_LID ? SHOP : id));
    const fresh = chats();
    fresh.remember(marked);
    expect([...fresh.all()].map(([n, c]) => [n, c.session])).toEqual([
      [SHOP, "b"],
    ]);
    expect(fresh.live(SHOP)).toBeUndefined();
    // The list goes before the log, whichever is read first.
    fresh.open(SHOP, who("d"), two);
    expect(fresh.all().get(SHOP)?.session).toBe("d");
    fresh.remember(marked);
    expect(fresh.all().get(SHOP)?.session).toBe("d");
    now += KEPT_MS;
    expect(fresh.all().size).toBe(0);
  });

  test("a file left behind does not lend the list its permissions", () => {
    writeFileSync(`${file}.tmp`, "", { mode: 0o644 });
    chats().open(SHOP, who("a"), two);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("numbers looked up are counted too", () => {
    const one = { perDay: 1 };
    for (let i = 0; i < LOOKUPS_PER_CHAT; i++)
      expect(chats().mayLookUp(one)).toBe(true);
    expect(chats().mayLookUp(one)).toBe(false);
    now += DAY + 1;
    expect(chats().mayLookUp(one)).toBe(true);
  });

  test("closes a while after the last text sent, and is still that session's", () => {
    chats().open(SHOP, who("a"), two);
    now += LIVE_MS - 1;
    chats().wrote(SHOP);
    now += LIVE_MS - 1;
    expect(chats().live(SHOP)).toBeDefined();
    now += 1;
    expect(chats().live(SHOP)).toBeUndefined();
    expect(chats().all().get(SHOP)!.session).toBe("a");
    // A first message again, for whoever sends it, and it counts.
    expect(chats().open(SHOP, who("b"), two)).toBe("opened");
    expect(chats().left(two)).toBe(1);
    now += KEPT_MS;
    chats().open(OTHER, who("b"), two);
    expect([...chats().all().keys()]).toEqual([OTHER]);
  });

  test("writing to a number that is not on it adds nothing", () => {
    chats().wrote(SHOP);
    expect(chats().all().size).toBe(0);
  });

  test("a list that cannot be read opens nothing, and says so once", () => {
    chats().open(SHOP, who("a"), two);
    const good = JSON.parse(readFileSync(file, "utf8"));
    for (const bad of [
      "{",
      "null",
      "[]",
      JSON.stringify({ ...good, version: 2 }),
      JSON.stringify({ ...good, chats: [] }),
      JSON.stringify({ ...good, opened: undefined }),
      JSON.stringify({ ...good, opened: ["today"] }),
      JSON.stringify({ ...good, lookups: null }),
      JSON.stringify({ ...good, chats: { [SHOP]: { session: "a" } } }),
      JSON.stringify({ ...good, chats: { [SHOP_LID]: good.chats[SHOP] } }),
    ]) {
      log = [];
      writeFileSync(file, bad);
      const list = chats();
      expect(list.live(SHOP)).toBeUndefined();
      expect(list.left(two)).toBe(0);
      expect(list.mayLookUp(two)).toBe(false);
      expect(list.open(OTHER, who("a"), two)).toBe("unsaved");
      list.wrote(SHOP);
      expect(readFileSync(file, "utf8")).toBe(bad);
      expect(log).toHaveLength(1);
    }
  });

  test("what cannot be written down is not opened", () => {
    file = join(dir, "no-such-folder", "list.json");
    expect(chats().open(SHOP, who("a"), two)).toBe("unsaved");
    expect(chats().mayLookUp(two)).toBe(false);
  });

  test("one process sees what another wrote", () => {
    const reader = chats();
    expect(reader.live(SHOP)).toBeUndefined();
    chats().open(SHOP, who("a"), two);
    expect(reader.live(SHOP)!.session).toBe("a");
  });
});
