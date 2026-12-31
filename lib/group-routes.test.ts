import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GroupRoutes,
  heldLine,
  parseRoutes,
  routesInstruction,
  RouteView,
  type Around,
  CHAT_GRANT_MAX_MS,
  sessionId,
  sessionKey,
  taskNames,
} from "./group-routes";

const G1 = "120363000000000001@g.us";
const G2 = "120363000000000002@g.us";
const OLD_STYLE = "15550001111-1600000000@g.us";
const DM = "15550002222@s.whatsapp.net";

const file = (routes: unknown, version: unknown = 1) =>
  JSON.stringify({ version, routes });
const route = (session: string | null, extra: object = {}) => ({
  session,
  name: "Studio",
  files: "/share/studio",
  ...extra,
});

describe("parseRoutes", () => {
  test("reads a route", () => {
    const { routes, problems } = parseRoutes(
      file({ [G1]: route("s1"), [OLD_STYLE]: route(null) }),
    );
    expect(routes.get(G1)).toEqual({
      session: "s1",
      name: "Studio",
      files: "/share/studio",
    });
    expect(routes.get(OLD_STYLE)?.session).toBeNull();
    expect(problems).toEqual([]);
  });

  test("a file without a folder is a route that allows no file", () => {
    const { routes, problems } = parseRoutes(
      file({ [G1]: { session: "s1", name: "Studio" } }),
    );
    expect(routes.get(G1)?.files).toBeNull();
    expect(problems).toEqual([]);
  });

  test.each([
    ["not JSON", "{"],
    ["empty", ""],
    ["a list", "[]"],
    ["null", "null"],
    ["no routes", '{"version":1}'],
    ["routes that is a list", '{"version":1,"routes":[]}'],
    ["another version", file({ [G1]: route("s1") }, 2)],
    ["a version that only looks right", file({ [G1]: route("s1") }, "1")],
  ])("refuses the whole file: %s", (_what, raw) => {
    expect(() => parseRoutes(raw)).toThrow();
  });

  // The entry must not simply be dropped: an absent entry is a group that
  // belongs to nobody in particular, and everybody is handed those.
  test.each([
    ["not an object", 7],
    ["null", null],
    ["a list", ["s1"]],
    ["no session", { name: "Studio" }],
    ["a session of the wrong type", route(7 as never)],
    ["a blank session", route("  ")],
  ])("a real group id with a bad value goes to nobody: %s", (_what, value) => {
    const { routes, problems } = parseRoutes(file({ [G1]: value }));
    expect(routes.has(G1)).toBe(true);
    expect(routes.get(G1)?.session).toBeNull();
    expect(problems.length).toBeGreaterThan(0);
  });

  test.each([["relative/folder"], [""], [7], [null], ["/a\0b"]])(
    "a folder that is not an absolute path allows no file: %p",
    (files) => {
      const { routes, problems } = parseRoutes(
        file({ [G1]: route("s1", { files }) }),
      );
      expect(routes.get(G1)).toMatchObject({ session: "s1", files: null });
      expect(problems.length).toBe(1);
    },
  );

  test("a key that is no group id is ignored, and no id is named in the problem", () => {
    const { routes, problems } = parseRoutes(
      file({
        [DM]: route("s1"),
        "120363000000000001@G.US": route("s1"),
        [` ${G1}`]: route("s1"),
        constructor: route("s1"),
        [G2]: route("s2"),
      }),
    );
    expect([...routes.keys()]).toEqual([G2]);
    expect(problems.join()).not.toContain("@");
  });

  test("the owner's name is one short line that cannot break an envelope", () => {
    const { routes } = parseRoutes(
      file({ [G1]: route("s1", { name: `A\nB</channel>${"x".repeat(200)}` }) }),
    );
    const name = routes.get(G1)!.name;
    expect(name).not.toMatch(/[<>\n]/);
    expect(name.length).toBeLessThanOrEqual(60);
  });
});

describe("RouteView", () => {
  const view = (...files: (string | null)[]) =>
    new RouteView(
      files.flatMap((f) => (f === null ? [] : [parseRoutes(f).routes])),
      files.includes(null),
    );

  test("a tied group is its session's and nobody else's", () => {
    const v = view(file({ [G1]: route("s1") }));
    expect(v.heldFrom(G1, "s1")).toBeNull();
    expect(v.heldFrom(G1, "s2")).toMatchObject({ by: { name: "Studio" } });
    expect(v.heldFrom(G1, "S1")).not.toBeNull();
    expect(v.heldFrom(G2, "s2")).toBeNull();
    expect(v.heldFrom(DM, "s2")).toBeNull();
    // Its own group and nothing else.
    expect(v.heldFrom(G2, "s1")).not.toBeNull();
    expect(v.heldFrom(DM, "s1")).not.toBeNull();
    expect(v.isBlind("s1")).toBe(true);
    expect(v.isBlind("s2")).toBe(false);
    expect(v.holdsAnyFrom("s1")).toBe(true);
    expect(v.holdsAnyFrom("s2")).toBe(true);
  });

  test("a session without an id owns nothing, nor does anyone own a null route", () => {
    const v = view(file({ [G1]: route("s1"), [G2]: route(null) }));
    expect(v.heldFrom(G1, "")).not.toBeNull();
    expect(v.heldFrom(G2, "")).not.toBeNull();
    expect(v.heldFrom(G2, "null")).not.toBeNull();
  });

  test("before any good file, every group is held and no other chat is", () => {
    const v = view(null);
    expect(v.heldFrom(G1, "s1")).toEqual({ by: "unknown" });
    expect(v.heldFrom(G2, "s1")).toEqual({ by: "unknown" });
    expect(v.heldFrom(DM, "s1")).toBeNull();
    expect(v.heldFrom("system", "s1")).toBeNull();
  });

  test("two files that disagree give the group to nobody", () => {
    const one = file({ [G1]: route("s1"), [G2]: route("s1") });
    const v = view(
      one,
      file({ [G1]: route("s2", { files: "/other", name: "Desk" }) }),
    );
    expect(v.routeOf(G1)).toEqual({
      session: null,
      name: "Studio / Desk",
      files: null,
    });
    expect(v.heldFrom(G2, "s1")).toBeNull();
    // The same file twice, in effect: nothing changes.
    expect(view(one, one).heldFrom(G1, "s1")).toBeNull();
  });

  test("no file at all holds nothing", () => {
    expect(view().heldFrom(G1, "")).toBeNull();
    expect(view().holdsAnyFrom("")).toBe(false);
  });
});

describe("GroupRoutes", () => {
  function setup(first?: string) {
    const dir = mkdtempSync(join(tmpdir(), "wa-routes-"));
    const path = join(dir, "routes.json");
    if (first !== undefined) writeFileSync(path, first);
    const said: string[] = [];
    const routes = new GroupRoutes((line) => said.push(line));
    routes.add(path);
    const replace = (raw: string) => {
      writeFileSync(path + ".tmp", raw);
      renameSync(path + ".tmp", path);
    };
    return { path, routes, said, replace };
  }

  test("is inactive until a file is named, and takes absolute paths only", () => {
    const routes = new GroupRoutes(() => {});
    expect(routes.active).toBe(false);
    for (const bad of [undefined, null, 7, "", "  ", "routes.json", {}])
      expect(routes.add(bad)).toBe(false);
    expect(routes.active).toBe(false);
    expect(routes.add("/x/routes.json")).toBe(true);
    expect(routes.add("/x/../x/routes.json")).toBe(false);
    expect(routes.paths()).toEqual(["/x/routes.json"]);
  });

  test("a change holds at the next look", () => {
    const { routes, replace } = setup(file({ [G1]: route("s1") }));
    expect(routes.now().heldFrom(G1, "s1")).toBeNull();
    replace(file({ [G1]: route("s2") }));
    expect(routes.now().heldFrom(G1, "s1")).not.toBeNull();
    expect(routes.now().heldFrom(G1, "s2")).toBeNull();
    replace(file({}));
    expect(routes.now().heldFrom(G1, "s1")).toBeNull();
  });

  // One session id for another: the same length, and the same time if the
  // clock is coarse. Only the inode tells them apart.
  test("a replacement of the same size and time is still seen", () => {
    const { path, routes, replace } = setup(file({ [G1]: route("s1") }));
    const at = new Date(1_700_000_000_000);
    utimesSync(path, at, at);
    expect(routes.now().heldFrom(G1, "s1")).toBeNull();
    writeFileSync(path + ".new", file({ [G1]: route("s2") }));
    utimesSync(path + ".new", at, at);
    renameSync(path + ".new", path);
    expect(routes.now().heldFrom(G1, "s2")).toBeNull();
    void replace;
  });

  test.each([
    ["half-written", '{"version":1,"routes":{"12036300000'],
    ["empty", ""],
    ["another version", file({}, 2)],
  ])("once good, a bad file changes nothing: %s", (_what, bad) => {
    const { path, routes, said } = setup(file({ [G1]: route("s1") }));
    routes.now();
    writeFileSync(path, bad);
    const v = routes.now();
    expect(v.heldFrom(G1, "s1")).toBeNull();
    expect(v.heldFrom(G1, "s2")).not.toBeNull();
    expect(v.heldFrom(G2, "s2")).toBeNull();
    routes.now();
    expect(said.length).toBe(1);
    expect(said[0]).toContain("last good routes");
  });

  test("once good, a file that is gone changes nothing, and its return does", () => {
    const { path, routes, replace } = setup(file({ [G1]: route("s1") }));
    routes.now();
    rmSync(path);
    expect(routes.now().heldFrom(G1, "s2")).not.toBeNull();
    expect(routes.now().heldFrom(G2, "s2")).toBeNull();
    replace(file({ [G2]: route("s2") }));
    expect(routes.now().heldFrom(G1, "s3")).toBeNull();
    expect(routes.now().heldFrom(G2, "s1")).not.toBeNull();
  });

  test.each([
    ["missing", undefined],
    ["half-written", '{"version":1,"ro'],
  ])("never good, every group waits until it is: %s", (_what, first) => {
    const { routes, said, replace } = setup(first);
    expect(routes.now().unreadable).toBe(true);
    expect(routes.now().heldFrom(G1, "s1")).toEqual({ by: "unknown" });
    expect(routes.now().heldFrom(DM, "s1")).toBeNull();
    expect(said.length).toBe(1);
    replace(file({ [G1]: route("s1") }));
    expect(routes.now().heldFrom(G1, "s1")).toBeNull();
    expect(routes.now().heldFrom(G2, "s2")).toBeNull();
  });

  test("a second file that was never readable silences nothing while one is good", () => {
    const { path, routes } = setup(file({ [G1]: route("s1") }));
    routes.add(path + ".missing");
    expect(routes.now().unreadable).toBe(false);
    expect(routes.now().heldFrom(G1, "s1")).toBeNull();
    expect(routes.now().heldFrom(G2, "s2")).toBeNull();
  });

  test("a file that is gone keeps its ties beside another one, and nobody has what they disagree on", () => {
    const { path, routes } = setup(file({ [G1]: route("s1") }));
    routes.now();
    const second = path + ".second";
    writeFileSync(second, file({}));
    routes.add(second);
    rmSync(path);
    for (let look = 0; look < 2; look++) {
      expect(routes.now().heldFrom(G1, "s1")).toBeNull();
      expect(routes.now().heldFrom(G1, "s2")).not.toBeNull();
    }
    writeFileSync(second, file({ [G1]: route("s2", { files: "/other" }) }));
    for (const session of ["s1", "s2"])
      expect(routes.now().heldFrom(G1, session)).not.toBeNull();
    expect(routes.now().routeOf(G1)).toMatchObject({
      session: null,
      files: null,
    });
    // Forgetting who is not there does not forget it either.
    expect(routes.forgetUnread(new Set())).toBe(false);
    // Its own next version does count.
    writeFileSync(path, file({}));
    expect(routes.now().heldFrom(G1, "s2")).toBeNull();
  });

  test("only a path that never was readable is forgotten with who named it", () => {
    const { path, routes } = setup(file({ [G1]: route("s1") }));
    routes.add(path + ".missing");
    expect(routes.forgetUnread(new Set([path + ".missing"]))).toBe(false);
    expect(routes.forgetUnread(new Set())).toBe(true);
    expect(routes.paths()).toEqual([path]);
  });

  test("a pipe, a folder or a huge file is not read", () => {
    const { path, said } = setup();
    const pipe = path + ".pipe";
    if (process.platform !== "win32") spawnSync("mkfifo", [pipe]);
    writeFileSync(path, " ".repeat(1024 * 1024 + 1));
    for (const bad of [pipe, tmpdir(), path]) {
      const routes = new GroupRoutes((line) => said.push(line));
      routes.add(bad);
      expect(routes.now().unreadable).toBe(true);
    }
    expect(said.join()).toContain("not a regular file");
    expect(said.join()).toContain("larger than 1 MB");
  });

  // Replaced between the look and the open: the text came from the new file, so
  // the new file's stamp is the one that goes with it.
  test("the stamp kept is the one of the file that was read", () => {
    let onDisk = "old";
    const read: string[] = [];
    const routes = new GroupRoutes(() => {}, {
      stamp: () => onDisk,
      read: () => {
        if (read.length === 0) onDisk = "new";
        read.push(onDisk);
        return { stamp: onDisk, raw: file({}) };
      },
    });
    routes.add("/routes.json");
    for (let i = 0; i < 3; i++) routes.now();
    expect(read).toEqual(["new"]);
  });

  test("a file that did not change is not read again", () => {
    let reads = 0;
    const routes = new GroupRoutes(() => {}, {
      stamp: () => "same",
      read: () => {
        reads++;
        return { stamp: "same", raw: file({ [G1]: route("s1") }) };
      },
    });
    routes.add("/routes.json");
    for (let i = 0; i < 5; i++) routes.now();
    expect(reads).toBe(1);
  });

  test("a file that could not be read is tried again although it did not change", () => {
    let readable = false;
    const routes = new GroupRoutes(() => {}, {
      stamp: () => "same",
      read: () => {
        if (!readable) throw Object.assign(new Error("no"), { code: "EACCES" });
        return { stamp: "same", raw: file({ [G1]: route("s1") }) };
      },
    });
    routes.add("/routes.json");
    expect(routes.now().unreadable).toBe(true);
    readable = true;
    expect(routes.now().unreadable).toBe(false);
  });
});

// Every chat has one owner: a default session is named beside a routes file.
describe("one owner per chat", () => {
  const LID = "777000111222@lid"; // the same person as DM
  const DM2 = "15550003333@s.whatsapp.net";
  const OWN = "15550001111@s.whatsapp.net";
  const NOW = 1_800_000_000_000;
  const HOUR = 60 * 60_000;
  const grant = (session: unknown, extra: object = {}) => ({
    session,
    name: "Iris",
    from: NOW - HOUR,
    until: NOW + HOUR,
    ...extra,
  });
  const around = (more: Partial<Around> = {}): Around => ({
    defaultName: "nora",
    defaults: new Set(["n1"]),
    isHere: () => true,
    keyOf: (id) => (id === LID ? DM : id),
    isOwn: (id) => id === OWN,
    now: NOW,
    businessOf: () => null,
    ...more,
  });
  const view = (
    chats: object,
    more: Partial<Around> = {},
    routes: object = { [G1]: route("s1") },
  ) => {
    const read = parseRoutes(JSON.stringify({ version: 1, routes, chats }));
    return new RouteView([read.routes], false, [read.chats], around(more));
  };
  const who = (v: RouteView, chat: string) =>
    ["n1", "s1", "iris", "other", ""].filter((s) => !v.heldFrom(chat, s));

  test("what nobody was given is the default session's alone", () => {
    const v = view({});
    for (const chat of [DM, LID, OWN, G2]) expect(who(v, chat)).toEqual(["n1"]);
    expect(who(v, G1)).toEqual(["s1"]);
    expect(["n1", "s1", "iris", ""].map((s) => v.isBlind(s))).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });

  test("the default session away: nobody's, and it is said who", () => {
    const v = view({}, { defaults: new Set() });
    expect(who(v, DM)).toEqual([]);
    expect(v.heldFrom(DM, "iris")).toEqual({
      by: { session: null, name: "nora", files: null },
    });
  });

  test("a direct chat given for a time, under either id of the person", () => {
    for (const [given, asked] of [
      [DM, LID],
      [LID, DM],
    ] as const) {
      const v = view({ [given]: grant("iris") });
      expect(who(v, asked)).toEqual(["iris"]);
      expect(who(v, DM2)).toEqual(["n1"]);
    }
  });

  test("it goes back when its time or its session is over", () => {
    const chats = { [DM]: grant("iris") };
    expect(who(view(chats, { now: NOW + HOUR }), DM)).toEqual(["n1"]);
    expect(who(view(chats, { now: NOW - HOUR - 1 }), DM)).toEqual(["n1"]);
    expect(who(view(chats, { isHere: (s) => s !== "iris" }), DM)).toEqual([
      "n1",
    ]);
  });

  test("only what was said since it was given is shown", () => {
    const v = view({ [DM]: grant("iris", { from: NOW - 1500 }) });
    const at = (ms: number) => ({
      chat_id: LID,
      ts: new Date(ms).toISOString(),
    });
    expect(v.maySee(at(NOW - 60_000), "iris")).toBe(false);
    // In the same second: WhatsApp's stamps are no finer.
    expect(v.maySee(at(NOW - 2000), "iris")).toBe(true);
    expect(v.maySee(at(NOW), "iris")).toBe(true);
    expect(v.maySee(at(NOW), "n1")).toBe(false);
    expect(v.maySee({ chat_id: LID, ts: "nonsense" }, "iris")).toBe(false);
  });

  test("one written before it was given is still handed to the default session", () => {
    const v = view({ [DM]: grant("iris", { from: NOW }) });
    const forWhom = (ms: number) =>
      ["n1", "iris", "s1"].filter((s) =>
        v.isFor({ chat_id: LID, ts: new Date(ms).toISOString() }, s),
      );
    expect(forWhom(NOW - 60_000)).toEqual(["n1"]);
    expect(forWhom(NOW)).toEqual(["iris"]);
  });

  test("two files that disagree about its group still leave its session blind", () => {
    const table = (session: string) =>
      parseRoutes(file({ [G1]: route(session) })).routes;
    const v = new RouteView(
      [table("s1"), table("s2")],
      false,
      [],
      around({ defaultName: null }),
    );
    for (const s of ["s1", "s2"]) expect(v.heldFrom(DM, s)).not.toBeNull();
    expect(v.heldFrom(DM, "other")).toBeNull();
  });

  test("given to two sessions, neither has it", () => {
    const both = { [DM]: grant("iris"), [LID]: grant("other") };
    expect(who(view(both), DM)).toEqual(["n1"]);
  });

  test("the owner's own chat and a group are never given this way", () => {
    expect(who(view({ [OWN]: grant("iris") }), OWN)).toEqual(["n1"]);
    const read = parseRoutes(
      JSON.stringify({
        version: 1,
        routes: {},
        chats: { [G2]: grant("iris") },
      }),
    );
    expect(read.chats.size).toBe(0);
    expect(read.problems.length).toBe(1);
  });

  test("an entry without an end, too long, or without a session gives nothing", () => {
    for (const bad of [
      grant("iris", { until: undefined }),
      grant("iris", { until: null }),
      grant("iris", { from: undefined }),
      grant("iris", { until: NOW - HOUR }),
      grant("iris", { from: NOW, until: NOW + CHAT_GRANT_MAX_MS + 1 }),
      grant("iris", { until: "2030" }),
      grant(""),
      grant(null),
      null,
      "iris",
    ])
      expect(who(view({ [DM]: bad }), DM)).toEqual(["n1"]);
    expect(
      parseRoutes(JSON.stringify({ version: 1, routes: {}, chats: [] }))
        .problems.length,
    ).toBe(1);
  });

  test("with no default session named, only the given chat changes", () => {
    const v = view(
      { [DM]: grant("iris") },
      { defaultName: null, defaults: new Set() },
    );
    expect(who(v, DM)).toEqual(["iris"]);
    expect(who(v, DM2)).toEqual(["n1", "iris", "other", ""]);
    expect(v.isBlind("iris")).toBe(false);
  });

  test("a default session is not enough without a routes file", () => {
    const v = new RouteView([], false, [], around());
    expect(who(v, DM)).toEqual(["n1", "s1", "iris", "other", ""]);
    expect(v.oneOwner).toBe(false);
  });

  test("the default session may have a group of its own and keeps the rest", () => {
    const v = view({}, {}, { [G1]: route("n1") });
    expect(who(v, G1)).toEqual(["n1"]);
    expect(who(v, DM)).toEqual(["n1"]);
  });

  describe("a business that a session wrote to", () => {
    const wroteTo = (session: string): Partial<Around> => ({
      businessOf: (id) =>
        id === DM || id === LID
          ? { session, name: "Iris", from: NOW - HOUR + 500 }
          : null,
    });

    test("is that session's alone, with a routes file or without", () => {
      for (const v of [
        view({}, wroteTo("iris")),
        new RouteView([], false, [], around(wroteTo("iris"))),
        new RouteView(
          [],
          false,
          [],
          around({ ...wroteTo("iris"), defaultName: null }),
        ),
      ])
        for (const id of [DM, LID]) {
          expect(who(v, id)).toEqual(["iris"]);
          expect(v.givenTo(id)?.session).toBe("iris");
        }
      expect(who(view({}, wroteTo("iris")), G1)).toEqual(["s1"]);
    });

    test("is nobody's while that session is away, and it is said whose", () => {
      const v = view({}, { ...wroteTo("iris"), isHere: () => false });
      expect(who(v, DM)).toEqual(["iris"]);
      expect(v.heldFrom(DM, "n1")).toEqual({
        by: { session: null, name: "Iris", files: null },
      });
    });

    test("goes to another one by the user's own word, for that time", () => {
      expect(who(view({ [DM]: grant("s1") }, wroteTo("iris")), LID)).toEqual([
        "s1",
      ]);
      const over = { [DM]: grant("s1", { until: NOW - 1 }) };
      expect(who(view(over, wroteTo("iris")), DM)).toEqual(["iris"]);
    });

    test("written to by a session without a name, those share it", () => {
      expect(who(view({}, wroteTo("")), DM)).toEqual([""]);
    });

    test("shows that session nothing from before it was opened", () => {
      const v = view({}, wroteTo("iris"));
      expect(v.since(DM, "iris")).toBe(NOW - HOUR);
      expect(v.since(DM, "n1")).toBe(0);
    });
  });

  test("sessionKey is the id, else the name, else nobody", () => {
    expect(sessionKey("s1", "nora")).toBe("s1");
    expect(sessionKey("", "nora")).toBe("name:nora");
    expect(sessionKey("", "")).toBe("");
  });
});

describe("what a session is told", () => {
  test("whose it is and how many wait, and nothing else", () => {
    const v = new RouteView([
      parseRoutes(file({ [G1]: route("s1"), [G2]: route(null) })).routes,
    ]);
    expect(heldLine("Club", v.heldFrom(G1, "s2")!, 3)).toBe(
      "Club: belongs to Studio. 3 waiting.",
    );
    expect(heldLine("Club", v.heldFrom(G2, "s2")!, 1)).toBe(
      "Club: belongs to Studio, which is not running. 1 waiting.",
    );
    expect(heldLine("Club", { by: "unknown" }, 2)).toContain("2 waiting");
  });

  test("the instructions name no group, because the routes change", () => {
    for (const kind of [null, true, false])
      expect(routesInstruction(kind)).not.toMatch(/@g\.us|@s\./);
  });

  test("sessionId trims, and is empty without the variable", () => {
    expect(sessionId({ WHATSAPP_SESSION_ID: " s1 " })).toBe("s1");
    expect(sessionId({})).toBe("");
  });

  test("a task names its chat in brackets, or by a group's id anywhere", () => {
    const line = "- [ ] [2026-01-02 10:00] [Film Club] cut the trailer";
    expect(taskNames(line, ["film club"])).toBe(true);
    expect(taskNames(line, ["Film"])).toBe(false);
    expect(taskNames(line, [undefined, ""])).toBe(false);
    expect(taskNames(`- [ ] trailer for ${G1}`, [G1])).toBe(true);
    expect(taskNames("- [ ] [x] film club dinner", ["Film Club"])).toBe(false);
  });
});
