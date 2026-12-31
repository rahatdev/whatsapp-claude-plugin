// A first message to a business that is not on the allowlist
// (access.json: "businessFirstMessage": { "enabled": true, "perDay": 10 }).
// Off unless the user switched it on in a terminal (scripts/access.ts).
//
// HOW A BUSINESS IS RECOGNISED. The number is on WhatsApp, and WhatsApp
// returns a business profile for that very number with something in it. A
// private account has none. That is all it says: anybody can install WhatsApp
// Business and fill one in, so a profile is no proof of an honest shop, of who
// runs it, or that the number belongs to the shop it names. Whatever cannot be
// asked, or is answered in any other way, is not a business.
//
// WHAT IT OPENS. One chat, for text, between that number and the ONE session
// that wrote to it, until LIVE_MS after the last message sent there. The
// number never goes into allowFrom, which also makes somebody a possible owner
// for permission questions. It is kept here, in a file of its own.
//
// Whose the chat is outlives that (KEPT_MS): its messages stay in the log for
// up to 30 days more, and are not to turn into everybody's when the time is
// over or the setting is switched off.

import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";

export const PER_DAY_DEFAULT = 10;
export const PER_DAY_MAX = 50;
/** How many numbers may be looked up for each one that may be opened. A
 *  session that works through a list of private numbers must not have
 *  WhatsApp asked about all of them. */
export const LOOKUPS_PER_CHAT = 4;

const DAY_MS = 24 * 60 * 60_000;
export const LIVE_MS = 14 * DAY_MS;
/** Longer than LIVE_MS and the longest life of a log line together. */
export const KEPT_MS = 45 * DAY_MS;

export type BusinessSetting = { perDay: number };

/** The setting out of access.json, null for off. Off is what everything means
 *  that is not exactly right: a limit nobody can read is no limit. */
export function parseBusinessSetting(value: unknown): BusinessSetting | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const { enabled, perDay = PER_DAY_DEFAULT } = value as {
    enabled?: unknown;
    perDay?: unknown;
  };
  if (enabled !== true || !isPerDay(perDay)) return null;
  return { perDay };
}

export function isPerDay(n: unknown): n is number {
  return (
    Number.isInteger(n) && (n as number) >= 1 && (n as number) <= PER_DAY_MAX
  );
}

const NUMBER = /^\d{5,20}@s\.whatsapp\.net$/;

/** Only a phone number in its one canonical form can be looked up. */
export const isNumber = (jid: string): boolean => NUMBER.test(jid);

// ─── The check ─────────────────────────────────────────────────────────

/** The two questions, as the linked device asks them. */
export type BusinessLookup = {
  onWhatsApp(
    number: string,
  ): Promise<{ jid: string; exists: unknown }[] | undefined>;
  getBusinessProfile(number: string): Promise<unknown>;
};

export type Verdict =
  { business: true; category: string } | { business: false; why: string };

const no = (why: string): Verdict => ({ business: false, why });

const said = (v: unknown): boolean =>
  typeof v === "string" ? v.trim() !== "" : Array.isArray(v) && v.some(said);

/** Whether WhatsApp says that this number is a business. Never throws.
 *  `keyOf` gives one form for the ids one account has. */
export async function askWhetherBusiness(
  number: string,
  lookup: BusinessLookup,
  keyOf: (jid: string) => string,
  timeoutMs: number,
): Promise<Verdict> {
  const isIt = (jid: unknown): boolean =>
    typeof jid === "string" && jid !== "" && keyOf(jid) === number;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("WhatsApp did not answer in time")),
      timeoutMs,
    );
  });
  try {
    const found = await Promise.race([lookup.onWhatsApp(number), late]);
    if (!Array.isArray(found)) return no("WhatsApp gave no answer about it");
    const known = found.filter((f) => f?.exists === true);
    if (known.length === 0) return no("the number is not on WhatsApp");
    if (known.length > 1 || !isIt(known[0]!.jid))
      return no("WhatsApp answered about another number");

    const profile = (await Promise.race([
      lookup.getBusinessProfile(number),
      late,
    ])) as Record<string, unknown> | null | undefined;
    if (typeof profile !== "object" || profile === null)
      return no("WhatsApp has no business profile for it");
    if (!isIt(profile.wid)) return no("WhatsApp answered about another number");
    // The library makes an object out of a bare entry as well, and an entry
    // with nothing in it says nothing about a business.
    const { category, description, address, email, website } = profile;
    if (![category, description, address, email, website].some(said))
      return no("its business profile is empty");
    return {
      business: true,
      category: typeof category === "string" ? category.trim() : "",
    };
  } catch (err) {
    return no(
      `the check failed (${err instanceof Error ? err.message : String(err)})`,
    );
  } finally {
    clearTimeout(timer);
  }
}

// ─── The list ──────────────────────────────────────────────────────────

export type BusinessChat = {
  /** The session that wrote to it (sessionKey), "" for one without a name.
   *  Those cannot be told apart, so they share the chat. */
  session: string;
  /** What to call that session. For people to read, never compared. */
  name: string;
  category: string;
  /** Epoch ms: when it was opened, and when it was last written to. What the
   *  business sends does not count, or it could keep its own door open. */
  openedAt: number;
  wroteAt: number;
};

type State = {
  chats: ReadonlyMap<string, BusinessChat>;
  /** When each chat of the last day was opened, and each number looked up.
   *  Apart from `chats`, so that nothing done to an entry gives a place back. */
  opened: readonly number[];
  lookups: readonly number[];
};

const EMPTY: State = { chats: new Map(), opened: [], lookups: [] };

/** Throws when any of it makes no sense: a list read in part would forget a
 *  chat or lower the count. */
export function parseBusinessChats(raw: string): State {
  const file = JSON.parse(raw) as Record<string, unknown> | null;
  const times = (v: unknown): number[] => {
    if (!Array.isArray(v) || !v.every((t) => Number.isFinite(t)))
      throw new Error("a list of times is damaged");
    return v;
  };
  if (file?.version !== 1) throw new Error("its version is not known");
  const list = file.chats;
  if (typeof list !== "object" || list === null || Array.isArray(list))
    throw new Error('it has no "chats"');
  const chats = new Map<string, BusinessChat>();
  for (const [number, value] of Object.entries(list)) {
    const c = value as Partial<BusinessChat> | null;
    if (
      !isNumber(number) ||
      typeof c?.session !== "string" ||
      typeof c.name !== "string" ||
      typeof c.category !== "string" ||
      !Number.isFinite(c.openedAt) ||
      !Number.isFinite(c.wroteAt)
    )
      throw new Error("an entry is damaged");
    const { session, name, category, openedAt, wroteAt } = c as BusinessChat;
    chats.set(number, { session, name, category, openedAt, wroteAt });
  }
  return { chats, opened: times(file.opened), lookups: times(file.lookups) };
}

/** On every log line of such a chat: whose it is. The log outlives the list
 *  when that is deleted or damaged, and must not become everybody's then. */
export type BusinessMark = Pick<BusinessChat, "session" | "name" | "openedAt">;

/** The marks in the log, the newest of each chat. A line that cannot be read
 *  is none. */
export function markedChats(
  log: string,
  keyOf: (jid: string) => string,
): Map<string, BusinessChat> {
  const chats = new Map<string, BusinessChat>();
  for (const line of log.split("\n")) {
    if (!line.includes('"business":{')) continue;
    try {
      const { chat_id, ts, business } = JSON.parse(line);
      const { session, name, openedAt } = business;
      const wroteAt = Date.parse(ts);
      const number = keyOf(chat_id);
      if (
        typeof session !== "string" ||
        typeof name !== "string" ||
        !Number.isFinite(openedAt) ||
        !Number.isFinite(wroteAt) ||
        (chats.get(number)?.openedAt ?? 0) > openedAt
      )
        continue;
      chats.set(number, { session, name, category: "", openedAt, wroteAt });
    } catch {}
  }
  return chats;
}

export type Opened = "opened" | "known" | "taken" | "full" | "unsaved";

/** The businesses that were written to. Every session on the machine reads the
 *  file; only the one that holds the WhatsApp connection writes it. */
export class BusinessChats {
  private stamp = "";
  private state: State | null = EMPTY;
  private trouble = "";
  /** Whose each chat was when that was last known. For ownership alone: it
   *  opens nothing (live). */
  private readonly owners = new Map<string, BusinessChat>();

  constructor(
    private readonly path: string,
    private readonly log: (line: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** What the file says now, null when that cannot be told. No file: nobody
   *  was ever written to. */
  private read(): State | null {
    try {
      const s = statSync(this.path);
      const stamp = [s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":");
      if (stamp === this.stamp) return this.state;
      const fd = openSync(this.path, "r");
      try {
        const o = fstatSync(fd);
        this.stamp = [o.ino, o.size, o.mtimeMs, o.ctimeMs].join(":");
        this.state = parseBusinessChats(readFileSync(fd, "utf8"));
        for (const [number, chat] of this.state.chats)
          this.owners.set(number, chat);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.stamp = "";
        this.state = EMPTY;
      } else {
        this.state = null;
        this.say(
          `the list of businesses written to cannot be read, so none is written to or heard until it is repaired or deleted: ${(err as Error).message}`,
        );
        return null;
      }
    }
    if (this.state) this.trouble = "";
    return this.state;
  }

  /** Each trouble once: the file is looked at with every message. */
  private say(trouble: string): void {
    if (trouble !== this.trouble) this.log(trouble);
    this.trouble = trouble;
  }

  private write(state: State): boolean {
    const now = this.now();
    // A time ahead of the clock counts as well: the clock was set back.
    const lately = (times: readonly number[]) =>
      times.filter((t) => t > now - DAY_MS);
    try {
      const tmp = `${this.path}.tmp`;
      // The mode counts only for a new file, so not into one left behind.
      rmSync(tmp, { force: true });
      writeFileSync(
        tmp,
        JSON.stringify(
          {
            version: 1,
            chats: Object.fromEntries(
              [...state.chats].filter(([, c]) => c.wroteAt > now - KEPT_MS),
            ),
            opened: lately(state.opened),
            lookups: lately(state.lookups),
          },
          null,
          2,
        ) + "\n",
        { mode: 0o600 },
      );
      renameSync(tmp, this.path);
      for (const [number, chat] of state.chats) this.owners.set(number, chat);
      return true;
    } catch (err) {
      this.log(`the list of businesses written to was not saved: ${err}`);
      return false;
    }
  }

  /** What the log says (markedChats). The list goes before it. */
  remember(marked: ReadonlyMap<string, BusinessChat>): void {
    const known = this.all();
    for (const [number, chat] of marked)
      if (!known.has(number)) this.owners.set(number, chat);
  }

  /** Every chat that has a session of its own because of this, open or not,
   *  and also when the list itself is gone or damaged. */
  all(): ReadonlyMap<string, BusinessChat> {
    this.read(); // remembers what it finds
    const since = this.now() - KEPT_MS;
    for (const [number, chat] of this.owners)
      if (chat.wroteAt <= since) this.owners.delete(number);
    return this.owners;
  }

  /** The chat with this number, while it is open. */
  live(number: string): BusinessChat | undefined {
    const chat = this.read()?.chats.get(number);
    return chat && chat.wroteAt > this.now() - LIVE_MS ? chat : undefined;
  }

  /** How many more can be opened now. */
  left({ perDay }: BusinessSetting): number {
    const state = this.read();
    return state ? Math.max(0, perDay - this.lately(state.opened)) : 0;
  }

  /** Counts one more number that WhatsApp is asked about, on disk and before
   *  it is asked. False: not this one. */
  mayLookUp({ perDay }: BusinessSetting): boolean {
    const state = this.read();
    if (!state || this.lately(state.lookups) >= perDay * LOOKUPS_PER_CHAT)
      return false;
    return this.write({ ...state, lookups: [...state.lookups, this.now()] });
  }

  /** Opens the chat for this session, counted on disk before anything is sent:
   *  a restart, or a second session, finds it counted. No await in here, so of
   *  two calls at once the second sees the first. */
  open(
    number: string,
    who: Pick<BusinessChat, "session" | "name" | "category">,
    { perDay }: BusinessSetting,
  ): Opened {
    const state = this.read();
    if (!state) return "unsaved";
    const known = this.live(number);
    if (known) return known.session === who.session ? "known" : "taken";
    if (this.lately(state.opened) >= perDay) return "full";
    const at = this.now();
    const chat = { ...who, openedAt: at, wroteAt: at };
    return this.write({
      ...state,
      chats: new Map(state.chats).set(number, chat),
      opened: [...state.opened, at],
    })
      ? "opened"
      : "unsaved";
  }

  /** Something was sent to it: it stays open for another LIVE_MS. */
  wrote(number: string): void {
    const state = this.read();
    const chat = state?.chats.get(number);
    if (!state || !chat) return;
    this.write({
      ...state,
      chats: new Map(state.chats).set(number, {
        ...chat,
        wroteAt: this.now(),
      }),
    });
  }

  private lately(times: readonly number[]): number {
    const since = this.now() - DAY_MS;
    return times.filter((t) => t > since).length;
  }
}
