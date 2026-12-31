import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OWN_PHONE, pause, until } from "./self-chat-fixture";
import {
  OlderSession,
  SharedConnection,
  type Session,
} from "./shared-connection-fixture";

// Who is told that messages wait in a group, how often, and whose reply answers
// them (tellWhatWaits, seenBy). Real server.ts processes on one fake
// connection, as in group-routes.test.ts.

const CLUB = "120363000000000001@g.us";
const OPEN = "120363000000000002@g.us"; // tied to nobody
const VOICE = "120363000000000004@g.us";
const PAT = "15550002222@s.whatsapp.net";
const access = {
  allowFrom: [OWN_PHONE, PAT],
  groups: {
    [CLUB]: { requireMention: false, allowFrom: [] },
    [OPEN]: { requireMention: false, allowFrom: [] },
    [VOICE]: { requireMention: false, allowFrom: [] },
  },
};

type Listener = Session | OlderSession;
const heard = (s: Listener): any[] => ("notes" in s ? s.notes() : s.received);
const notices = (s: Listener) =>
  heard(s).filter((n) =>
    String(n.params.meta.message_id).startsWith("waiting-"),
  );
// Longer than one look at what waits (WAITING_TICK_MS).
const aLook = () => pause(5700);

let count = 0;
/** A message in a group, on disk before this returns. */
async function says(wa: SharedConnection, group: string): Promise<string> {
  const id = `WAIT${++count}`;
  await wa.arrives({
    key: { remoteJid: group, participant: PAT, fromMe: false, id },
    message: { conversation: `text of ${id}` },
  });
  await until(() => wa.logged().some((l) => l.id === id));
  return id;
}

describe("what waits in a tied group", () => {
  const wa = new SharedConnection(access);
  let holder: Session; // holds the connection
  let owner: Session;
  const tie = (session: string | null) =>
    wa.route({ [CLUB]: { session, name: "Studio" } });
  const isAnswered = (id: string) =>
    wa.logged().find((l) => l.id === id).replied === true;
  /** One that nobody was handed. */
  async function missed(): Promise<string> {
    tie(null);
    const id = await says(wa, CLUB);
    // The log comes first; whose it is now is looked up a moment later.
    const unseen = join(wa.dir, ".unseen-messages.json");
    await until(
      () =>
        existsSync(unseen) && readFileSync(unseen, "utf8").includes(`"${id}"`),
    );
    tie("owner");
    return id;
  }

  beforeAll(async () => {
    tie("owner");
    holder = await wa.join("holder");
    owner = await wa.join("owner");
  }, 60000);
  afterAll(() => wa.end(), 30000);

  test("is announced once while it still waits, and what was handed over never is", async () => {
    const unseen = await missed();
    await until(() => notices(owner).length === 1, 12000);
    expect(notices(owner)[0].params.content).toContain("1 message(s)");
    // Each of these makes the next look a real one; neither is news.
    const live = await says(wa, CLUB);
    const open = await says(wa, OPEN);
    await until(() => !!owner.noteFor(live) && !!holder.noteFor(open));
    await aLook();
    expect(isAnswered(unseen)).toBe(false);
    expect(notices(owner).length).toBe(1);
    expect(notices(holder)).toEqual([]);

    // The reply answers the one it was handed, not the one it only heard of.
    await owner.say("reply", { chat_id: CLUB, text: "sure" });
    expect([isAnswered(live), isAnswered(unseen)]).toEqual([true, false]);
  }, 40000);

  test("is answered by a reply once any reading tool has shown it", async () => {
    for (const [tool, args] of [
      ["wait_for_messages", {}],
      ["unreplied", {}],
      ["catch_up", { chat: CLUB }],
    ] as const) {
      const id = await missed();
      await owner.say("reply", { chat_id: CLUB, text: "unread" });
      expect(isAnswered(id)).toBe(false);
      expect(await owner.say(tool, args)).toContain(`text of ${id}`);
      await owner.say("reply", { chat_id: CLUB, text: "read" });
      expect(isAnswered(id)).toBe(true);
    }
  }, 40000);

  // The id of a session that is still there says nothing new about it. The
  // second round is the session that holds the connection, which is on no
  // socket.
  test("a second connection under an id takes nothing from the first", async () => {
    for (const [id, session] of [
      ["owner", owner],
      ["holder", holder],
    ] as const) {
      tie(id);
      const live = await says(wa, CLUB);
      await until(() => !!session.noteFor(live));
      const before = notices(session).length;
      const twin = await OlderSession.join(wa.dir, { session: id });
      await aLook();
      expect(notices(session).length).toBe(before);
      expect(notices(twin)).toEqual([]);
      await session.say("reply", { chat_id: CLUB, text: "mine" });
      expect(isAnswered(live)).toBe(true);
      twin.leave();
    }
    tie("owner");
  }, 40000);

  test("a new process under an old id has been told and shown nothing", async () => {
    const before = notices(owner).length;
    const told = await missed();
    await until(() => notices(owner).length === before + 1, 12000);
    const seen = await says(wa, CLUB);
    await until(() => !!owner.noteFor(seen));
    await owner.stop();
    owner = await wa.join("owner");
    await until(() => notices(owner).length === 1, 12000);
    expect(notices(owner)[0].params.content).toContain("2 message(s)");
    await owner.say("reply", { chat_id: CLUB, text: "just arrived" });
    expect([isAnswered(told), isAnswered(seen)]).toEqual([false, false]);
    await owner.say("unreplied");
    await owner.say("reply", { chat_id: CLUB, text: "both" });
    expect([isAnswered(told), isAnswered(seen)]).toEqual([true, true]);
  }, 60000);

  // Gone and back between two looks: nothing else changed that would make the
  // next one a real one.
  test("a session that is back at once is told again", async () => {
    tie("visitor");
    const id = await says(wa, CLUB);
    for (let visit = 0; visit < 2; visit++) {
      const visitor = await OlderSession.join(wa.dir, { session: "visitor" });
      await until(() => notices(visitor).length === 1, 12000);
      await aLook(); // the one that finds nothing new
      visitor.leave();
      await pause(200);
    }
    tie("owner");
    await owner.say("unreplied");
    await owner.say("reply", { chat_id: CLUB, text: "got it" });
    expect(isAnswered(id)).toBe(true);
  }, 40000);

  test("of a group that is free again everybody is told, once", async () => {
    const before = [holder, owner].map((s) => notices(s).length);
    const nobody = { session: null, name: "Studio" };
    wa.route({ [CLUB]: nobody, [VOICE]: nobody });
    await says(wa, CLUB);
    await says(wa, VOICE);
    wa.route({});
    const news = () =>
      [holder, owner].map((s, i) => notices(s).slice(before[i]));
    await until(() => news().every((n) => n.length === 2), 12000);
    for (const told of news()) {
      expect(told.map((n) => n.params.meta.chat_id).sort()).toEqual([
        CLUB,
        VOICE,
      ]);
      expect(new Set(told.map((n) => n.params.meta.message_id)).size).toBe(2);
      expect(JSON.stringify(told)).not.toContain("text of");
    }
    // Somebody without an id joins: no reason to say it again.
    const late = await OlderSession.join(wa.dir);
    await aLook();
    expect(news().map((n) => n.length)).toEqual([2, 2]);
    expect(notices(late)).toEqual([]);
    late.leave();
  }, 40000);

  test("everybody is told of it also when its session had been told before", async () => {
    tie("owner");
    const had = notices(owner).length;
    await missed();
    await until(() => notices(owner).length > had, 12000);
    const before = notices(holder).length;
    wa.route({});
    await until(() => notices(holder).length > before, 12000);
    await aLook();
    expect(notices(holder).length).toBe(before + 1);
  }, 40000);
});

// None of these sessions has the variables; what holds the groups back is a
// path that one visitor named and nobody could ever read.
describe("a path that never was readable", () => {
  const wa = new SharedConnection(access);
  const routes = join(wa.root, "nowhere.json");
  afterAll(() => wa.end(), 30000);
  // Longer than the others are given to come back to a new holder of the
  // connection (ROUTES_RETURN_MS).
  const allBack = () => pause(10500);
  const reaches = async (sessions: Session[]) => {
    const id = await says(wa, CLUB);
    await pause(500);
    return sessions.map((s) => !!s.noteFor(id));
  };

  test("holds the groups while the session that named it is there, and no longer", async () => {
    const first = await wa.join();
    const second = await wa.join();
    const third = await wa.join();
    const all = [first, second, third];
    await allBack();

    const visitor = await OlderSession.join(wa.dir, { routes });
    expect(await reaches(all)).toEqual([false, false, false]);
    visitor.leave();
    await until(() => all.every((s) => notices(s).length === 1), 12000);
    expect(notices(second)[0].params.content).toContain("1 message(s)");
    expect(await reaches(all)).toEqual([true, true, true]);

    await second.say("reply", { chat_id: CLUB, text: "all read" });

    // The connection moves while a visitor is there, who does not come back.
    await OlderSession.join(wa.dir, { routes });
    expect(await reaches(all)).toEqual([false, false, false]);
    await first.stop();
    let rest = await moved([second, third]);
    // Who named it may still be on the way.
    expect(await reaches(rest)).toEqual([false, false]);
    await until(() => rest.every((s) => notices(s).length === 2), 25000);
    // The one held back before the move as well as the one after it.
    for (const s of rest)
      expect(notices(s)[1].params.content).toContain("2 message(s)");
    expect(await reaches(rest)).toEqual([true, true]);

    // It moves again, and this time the visitor does come back.
    await OlderSession.join(wa.dir, { routes });
    expect(await reaches(rest)).toEqual([false, false]);
    await rest[0].stop();
    rest = await moved([rest[1]]);
    // Somebody else leaving meanwhile does not mean that this one is not coming.
    const passing = await OlderSession.join(wa.dir, {
      routes: join(wa.root, "nor-here.json"),
    });
    passing.leave();
    expect(await reaches(rest)).toEqual([false]);
    const back = await OlderSession.join(wa.dir, { routes });
    await allBack();
    expect(await reaches(rest)).toEqual([false]);
    back.leave();
    await until(() => notices(rest[0]).length === 3, 12000);
    expect(await reaches(rest)).toEqual([true]);
  }, 150000);

  /** Whoever of these holds the connection now comes first. */
  async function moved(sessions: Session[]): Promise<Session[]> {
    const won = (s: Session) => s.stderr.includes("won the singleton lock");
    await until(() => sessions.some(won), 20000);
    const holder = sessions.find(won)!;
    await wa.movedTo(holder);
    const others = sessions.filter((s) => s !== holder);
    const links = (s: Session) =>
      s.stderr.split("ipc: connected to primary").length - 1;
    const lost = (s: Session) =>
      s.stderr.split("ipc: lost the primary").length - 1;
    await until(() => others.every((s) => links(s) > lost(s)), 20000);
    return [holder, ...others];
  }
});
