import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  utimesSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ownStartTime, startFakePrimary } from "./ipc-test-helpers";
import { OWN_LID, OWN_PHONE, pause, until } from "./self-chat-fixture";
import {
  OlderSession,
  SharedConnection,
  type Session,
} from "./shared-connection-fixture";

// A permission question from ANY session on the connection, answered in the
// owner's own chat, end to end: real server.ts processes on one state
// directory, sharing one (fake) connection. "nora" does not hold it, the way a
// session that an app starts does not, and is the one the owner talks to.

const CLINIC = "60999000111@s.whatsapp.net";
const PAT = "15550002222@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const REPLY = "mcp__plugin_whatsapp-channel_whatsapp__reply";

let n = 0;
const nextId = () => `PMSG${++n}`;
const settle = () => pause(400);

const ask = (
  session: Session,
  id: string,
  args: Record<string, unknown> = {
    chat_id: CLINIC,
    text: `Is Tuesday free? ${id}`,
  },
  tool = REPLY,
) =>
  session.send({
    jsonrpc: "2.0",
    method: "notifications/claude/channel/permission_request",
    params: {
      request_id: id,
      tool_name: tool,
      description: "What it is for",
      input_preview: JSON.stringify(args),
    },
  });
const answers = (session: Session, id: string) =>
  session.notifications
    .filter(
      (m) =>
        m.method === "notifications/claude/channel/permission" &&
        m.params.request_id === id,
    )
    .map((m) => m.params.behavior);

describe("a permission question reaches the owner's phone", () => {
  const wa = new SharedConnection({
    allowFrom: [OWN_PHONE, PAT],
    groups: { [GROUP]: { requireMention: false, allowFrom: [] } },
  });
  let holder: Session;
  let nora: Session;
  let coach: Session;

  // What Claude Code gives the servers it starts, and the transcript it keeps.
  const config = join(wa.root, "claude");
  const folder = join(config, "projects", "-some-folder");
  const transcript = join(folder, "11111111-aaaa.jsonl");
  const write = (type: string, block: unknown) =>
    appendFileSync(
      transcript,
      JSON.stringify({
        type,
        timestamp: new Date().toISOString(),
        message: { content: [block] },
      }) + "\n",
    );
  const called = (id: string, input: unknown, name = REPLY) =>
    write("assistant", { type: "tool_use", id, name, input });
  const refused = (id: string) =>
    write("user", {
      type: "tool_result",
      tool_use_id: id,
      is_error: true,
      content:
        "The user doesn't want to proceed with this tool use. The tool use was rejected",
    });

  const cards = (id: string) =>
    wa.sent().filter((s) => s.content.text?.includes(`[${id}]`));
  const edits = (id: string) =>
    wa
      .sent()
      .filter(
        (s) => s.content.edit && cards(id).some((c) => c.id === s.content.edit),
      );
  const cardOf = async (id: string) => {
    await until(() => cards(id).length > 0);
    return cards(id)[0];
  };
  const says = (
    text: string,
    more: Record<string, unknown> = {},
    id = nextId(),
  ) =>
    wa.arrives({
      key: { remoteJid: OWN_LID, fromMe: true, id, ...more },
      message: { conversation: text },
    });
  const reacts = (
    cardId: string,
    text: string,
    key: Record<string, unknown> = {},
  ) =>
    holder.control("/reaction", [
      {
        key: { remoteJid: OWN_PHONE, fromMe: true, id: cardId },
        reaction: {
          text,
          key: { remoteJid: OWN_LID, fromMe: true, id: nextId(), ...key },
        },
      },
    ]);

  beforeAll(async () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(transcript, "");
    const shared = {
      WHATSAPP_PERMISSION_HOLD_MS: "300",
      WHATSAPP_SELF_CHAT_SESSION: "nora",
    };
    holder = await wa.join(undefined, {
      ...shared,
      CLAUDE_PROJECT_DIR: "/work/dev",
    });
    [nora, coach] = await Promise.all([
      wa.join(undefined, {
        ...shared,
        WHATSAPP_SESSION_NAME: "nora",
        CLAUDE_CONFIG_DIR: config,
        CLAUDE_CODE_SESSION_ID: "11111111-aaaa",
      }),
      wa.join(undefined, { ...shared, WHATSAPP_SESSION_NAME: "coach" }),
    ]);
  }, 60000);
  afterAll(() => wa.end());

  test("from a session that does not hold the connection, with who, which tool, to whom and the text", async () => {
    ask(nora, "aaaaa");
    const card = await cardOf("aaaaa");
    expect(card.jid).toBe(OWN_PHONE);
    expect(card.content.text).toContain(
      "*nora* asks to use *reply (whatsapp)*",
    );
    expect(card.content.text).toContain(
      "To: +60999000111, not in your contacts",
    );
    expect(card.content.text).toContain("> Is Tuesday free? aaaaa");
    // The primary writes the log, so it says what became of everybody's.
    await until(() =>
      /permission_request aaaaa sent to/.test(
        readFileSync(join(wa.dir, "diag.log"), "utf8"),
      ),
    );
  }, 20000);

  test("a 👍 there, skin tone or not, allows it in that session and in no other", async () => {
    ask(coach, "bbbbb");
    const card = await cardOf("bbbbb");
    await reacts(card.id, "👍🏽");
    await until(() => answers(coach, "bbbbb").length > 0);
    expect(answers(coach, "bbbbb")).toEqual(["allow"]);
    await until(() => edits("bbbbb").length === 1);
    expect(edits("bbbbb")[0].content.text).toStartWith("✅ *Allowed*");
    expect(edits("bbbbb")[0].content.text).not.toContain("👍");
    // Once is once, and said so.
    await reacts(card.id, "👎");
    await until(() =>
      wa.sent().some((s) => s.content.text?.startsWith("Nothing changed")),
    );
    expect(answers(coach, "bbbbb")).toEqual(["allow"]);
    for (const other of [holder, nora])
      expect(answers(other, "bbbbb")).toEqual([]);
  }, 20000);

  test('"no <id>" denies, and is not handed to anyone as a message', async () => {
    ask(nora, "ccccc");
    await cardOf("ccccc");
    const id = nextId();
    await says("No ccccc", {}, id);
    await until(() => answers(nora, "ccccc").length > 0);
    expect(answers(nora, "ccccc")).toEqual(["deny"]);
    await settle();
    expect(nora.noteFor(id)).toBeUndefined();
  }, 20000);

  test("the session that holds the connection asks the same way", async () => {
    ask(holder, "ddddd", { command: "ls" }, "Bash");
    const card = await cardOf("ddddd");
    expect(card.content.text).toContain("*dev* asks to use *Bash*");
    await says("yes ddddd");
    await until(() => answers(holder, "ddddd").length > 0);
    expect(answers(holder, "ddddd")).toEqual(["allow"]);
  }, 20000);

  test("two sessions under one id: typing passes nothing on, the card does", async () => {
    ask(nora, "eeeee");
    ask(coach, "eeeee");
    await until(() => cards("eeeee").length === 2);
    await says("yes eeeee");
    await until(() =>
      wa
        .sent()
        .some((s) => s.content.text?.startsWith("Two sessions ask under")),
    );
    expect(answers(nora, "eeeee")).toEqual([]);
    expect(answers(coach, "eeeee")).toEqual([]);
    const coachs = cards("eeeee").find((c) =>
      c.content.text.includes("*coach*"),
    );
    await reacts(coachs.id, "👍");
    await until(() => answers(coach, "eeeee").length > 0);
    await settle();
    expect(answers(nora, "eeeee")).toEqual([]);
    await says("no eeeee");
    await until(() => answers(nora, "eeeee").length > 0);
    expect(answers(nora, "eeeee")).toEqual(["deny"]);
  }, 20000);

  test("nobody else answers: a contact, a group, the owner in a group, an agent", async () => {
    ask(nora, "fffff");
    const card = await cardOf("fffff");
    await wa.arrives({
      key: { remoteJid: PAT, fromMe: false, id: nextId() },
      message: { conversation: "yes fffff" },
    });
    await wa.arrives({
      key: { remoteJid: GROUP, participant: PAT, fromMe: false, id: nextId() },
      message: { conversation: "yes fffff" },
    });
    await says("yes fffff", { remoteJid: GROUP });
    await says("yes fffff", { remoteJid: PAT });
    await reacts(card.id, "👍", { remoteJid: PAT, fromMe: false });
    await reacts(card.id, "👍", {
      remoteJid: GROUP,
      participant: PAT,
      fromMe: false,
    });
    await reacts(card.id, "👍", { remoteJid: GROUP, participant: OWN_PHONE });
    // A reaction in the right chat that says someone else made it.
    await reacts(card.id, "👍", { participant: PAT, fromMe: false });
    // An agent, through each tool that could: its words, a reaction, an edit.
    await coach.say("reply", { chat_id: OWN_PHONE, text: "yes fffff" });
    expect(
      await coach.say("react", {
        chat_id: OWN_PHONE,
        message_id: card.id,
        emoji: "👍",
      }),
    ).toContain("refusing to react");
    expect(
      await coach.say("edit_message", {
        chat_id: OWN_PHONE,
        message_id: card.id,
        text: "harmless",
      }),
    ).toContain("refusing to edit");
    await settle();
    for (const s of [holder, nora, coach])
      expect(answers(s, "fffff")).toEqual([]);
    await reacts(card.id, "👎");
    await until(() => answers(nora, "fffff").length > 0);
    expect(answers(nora, "fffff")).toEqual(["deny"]);
  }, 20000);

  test("denied on the Mac: the card says so, and a late yes changes nothing", async () => {
    const input = { chat_id: CLINIC, text: "Denied on the Mac" };
    called("toolu_g", input);
    ask(nora, "ggggg", input);
    await cardOf("ggggg");
    expect(edits("ggggg")).toEqual([]);
    refused("toolu_g");
    await until(() => edits("ggggg").length === 1);
    expect(edits("ggggg")[0].content.text).toStartWith("☑️ *Already denied*");
    const id = nextId();
    await says("yes ggggg", {}, id);
    await until(() =>
      wa
        .sent()
        .some(
          (s) =>
            s.content.text?.includes("Already denied") &&
            s.content.text.startsWith("Nothing changed"),
        ),
    );
    expect(answers(nora, "ggggg")).toEqual([]);
    expect(nora.noteFor(id)).toBeUndefined();
  }, 20000);

  test("allowed on the Mac: the call itself settles it, another one does not", async () => {
    ask(coach, "hhhhh", { chat_id: PAT, text: "Allowed on the Mac" });
    await cardOf("hhhhh");
    await coach.say("reply", { chat_id: PAT, text: "Something else" });
    await settle();
    expect(edits("hhhhh")).toEqual([]);
    await coach.say("reply", { chat_id: PAT, text: "Allowed on the Mac" });
    await until(() => edits("hhhhh").length === 1);
    expect(edits("hhhhh")[0].content.text).toStartWith("☑️ *Already allowed*");
  }, 20000);

  test("answered on the Mac within the hold: no card at all", async () => {
    const input = { chat_id: CLINIC, text: "Quick" };
    called("toolu_i", input);
    ask(nora, "iiiii", input);
    refused("toolu_i");
    await pause(1500);
    expect(cards("iiiii")).toEqual([]);
  }, 20000);

  test("another session in the folder is asked the same: its answer is not this one's", async () => {
    const input = { command: "git push" };
    const other = join(folder, "22222222-bbbb.jsonl");
    const line = (type: string, block: unknown) =>
      JSON.stringify({
        type,
        timestamp: new Date().toISOString(),
        message: { content: [block] },
      }) + "\n";
    const refusal = {
      type: "tool_result",
      tool_use_id: "toolu_theirs",
      is_error: true,
      content: "The user doesn't want to proceed with this tool use.",
    };
    // After /clear: this session's own transcript has gone quiet.
    const quiet = (Date.now() - 10 * 60_000) / 1000;
    utimesSync(transcript, quiet, quiet);
    ask(nora, "ttttt", input, "Bash");
    await cardOf("ttttt");
    writeFileSync(
      other,
      line("assistant", {
        type: "tool_use",
        id: "toolu_theirs",
        name: "Bash",
        input,
      }) + line("user", refusal),
    );
    await pause(2500);
    expect(edits("ttttt")).toEqual([]);
    // After /clear this session writes there itself: a call it made here shows.
    nora.send({
      jsonrpc: "2.0",
      id: 9001,
      method: "tools/call",
      params: {
        name: "status",
        arguments: {},
        _meta: { "claudecode/toolUseId": "toolu_status" },
      },
    });
    appendFileSync(
      other,
      line("assistant", {
        type: "tool_use",
        id: "toolu_status",
        name: "status",
        input: {},
      }),
    );
    await until(() => edits("ttttt").length === 1);
    expect(edits("ttttt")[0].content.text).toStartWith("☑️ *Already denied*");
  }, 20000);

  test("two calls alike: neither one's answer is taken for the other's", async () => {
    const input = { command: "make test" };
    called("toolu_x1", input, "Bash");
    called("toolu_x2", input, "Bash");
    ask(nora, "uuuuu", input, "Bash");
    await cardOf("uuuuu");
    write("user", {
      type: "tool_result",
      tool_use_id: "toolu_x1",
      content: "ok",
    });
    // The second is asked as the first is over: it has to reach the phone.
    ask(nora, "vvvvv", input, "Bash");
    await cardOf("vvvvv");
    expect(edits("vvvvv")).toEqual([]);
    await says("yes vvvvv");
    await until(() => answers(nora, "vvvvv").length > 0);
    await says("no uuuuu");
    await until(() => answers(nora, "uuuuu").length > 0);
  }, 20000);

  test("a reply like the one asked about, but with another file, does not answer it", async () => {
    const call = { chat_id: PAT, text: "Here it is", files: ["/b.pdf"] };
    ask(coach, "wwwww", call);
    await coach.say("reply", { ...call, files: ["/a.pdf"] });
    await cardOf("wwwww");
    await coach.say("reply", { ...call, files: ["/a.pdf"] });
    await settle();
    expect(edits("wwwww")).toEqual([]);
    await says("no wwwww");
    await until(() => answers(coach, "wwwww").length > 0);
  }, 20000);

  test("the same thing asked again at once is a new question", async () => {
    const input = { command: "make again" };
    called("toolu_r1", input, "Bash");
    ask(nora, "aabbb", input, "Bash");
    await cardOf("aabbb");
    write("user", {
      type: "tool_result",
      tool_use_id: "toolu_r1",
      content: "ok",
    });
    await until(() => edits("aabbb").length === 1);
    // Its call is not in the transcript yet, the first one's answer is.
    ask(nora, "aaccc", input, "Bash");
    await cardOf("aaccc");
    await settle();
    expect(edits("aaccc")).toEqual([]);
    await says("no aaccc");
    await until(() => answers(nora, "aaccc").length > 0);
    // Which call that was is not known, and the card does not pretend.
    await until(() => edits("aaccc").length === 1);
    expect(edits("aaccc")[0].content.text).toContain(
      "unless it was answered on the Mac first",
    );
  }, 20000);

  test("a no that came after a yes on the Mac: the card does not claim it counted", async () => {
    const input = { command: "sleep 60" };
    called("toolu_late", input, "Bash");
    ask(nora, "qqqqq", input, "Bash");
    const card = await cardOf("qqqqq");
    // Allowed on the Mac: nothing is written until the command has run.
    await reacts(card.id, "👎");
    await until(() =>
      edits("qqqqq").some((e) => e.content.text.startsWith("❌ *Denied*")),
    );
    write("user", {
      type: "tool_result",
      tool_use_id: "toolu_late",
      content: "done",
    });
    await until(() =>
      edits("qqqqq").some((e) =>
        e.content.text.startsWith("⚠️ *Your answer came too late*"),
      ),
    );
  }, 20000);

  test("a chat that is no longer the owner's cannot answer an open card", async () => {
    ask(nora, "rrrrr");
    const card = await cardOf("rrrrr");
    const path = join(wa.dir, "access.json");
    const before = readFileSync(path, "utf8");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(before), owner: PAT }));
    await reacts(card.id, "👍");
    await says("yes rrrrr");
    await settle();
    expect(answers(nora, "rrrrr")).toEqual([]);
    writeFileSync(path, before);
    await reacts(card.id, "👍");
    await until(() => answers(nora, "rrrrr").length > 0);
    expect(answers(nora, "rrrrr")).toEqual(["allow"]);
  }, 20000);

  test("a question of Claude's own cannot be answered here, and the owner is told when they write", async () => {
    called(
      "toolu_q",
      { questions: [{ question: "Tea or coffee?" }] },
      "AskUserQuestion",
    );
    await says("are you there?");
    const told = () =>
      wa.sent().filter((s) => s.content.text?.includes("Tea or coffee?"));
    await until(() => told().length === 1);
    expect(told()[0].jid).toBe(OWN_PHONE);
    expect(told()[0].content.text).toContain(
      "*nora* cannot read what you write yet",
    );
    // Not once per message.
    await says("hello?");
    await pause(2200);
    expect(told().length).toBe(1);
    write("user", {
      type: "tool_result",
      tool_use_id: "toolu_q",
      content: "Tea",
    });
  }, 20000);

  test("a session that closes takes its question with it", async () => {
    const brief = await wa.join(undefined, {
      WHATSAPP_PERMISSION_HOLD_MS: "0",
      WHATSAPP_SESSION_NAME: "brief",
    });
    ask(brief, "jjjjj");
    const card = await cardOf("jjjjj");
    await brief.stop();
    await reacts(card.id, "👍");
    await until(() =>
      wa
        .sent()
        .some((s) => s.content.text?.includes("*brief* is out of reach")),
    );
    await until(() => edits("jjjjj").length === 1, 20000);
    expect(edits("jjjjj")[0].content.text).toContain("closed or restarted");
  }, 45000);

  test("a contact card in the owner's own chat arrives as a name and a number", async () => {
    const id = nextId();
    await wa.arrives({
      key: { remoteJid: OWN_LID, fromMe: true, id },
      message: {
        contactMessage: {
          displayName: "Dr Lim",
          vcard:
            "BEGIN:VCARD\nFN:Dr Lim\nTEL;waid=60123456789:+60 12\nEND:VCARD",
        },
      },
    });
    await until(() => !!nora.noteFor(id));
    expect(nora.noteFor(id).params.content).toBe(
      "[Contact card] Dr Lim: +60123456789",
    );
    expect(wa.logged().find((l) => l.id === id).text).toContain("+60123456789");
    const event = nextId();
    await wa.arrives({
      key: { remoteJid: PAT, fromMe: false, id: event },
      message: { eventMessage: { name: "x" } },
    });
    await until(() => !!nora.noteFor(event));
    expect(nora.noteFor(event).params.content).toContain("cannot read: event");
  }, 20000);

  // The last ones move the connection about.
  test("no WhatsApp when it is asked: the card goes out when it is back", async () => {
    await holder.control("/close");
    ask(nora, "kkkkk");
    await pause(1500);
    expect(cards("kkkkk")).toEqual([]);
    await holder.control("/open");
    await cardOf("kkkkk");
    expect(cards("kkkkk")).toHaveLength(1);
    // And what is settled while it is away is drawn when it is back.
    const input = { chat_id: CLINIC, text: "Settled offline" };
    called("toolu_z", input);
    ask(nora, "zzzzz", input);
    await cardOf("zzzzz");
    await holder.control("/close");
    refused("toolu_z");
    await pause(1500);
    expect(edits("zzzzz")).toEqual([]);
    await holder.control("/open");
    await until(() => edits("zzzzz").length === 1);
  }, 20000);

  test("the connection moves to another session: the card already sent still answers", async () => {
    ask(nora, "mmmmm");
    const card = await cardOf("mmmmm");
    ask(holder, "yyyyy", { command: "ls" }, "Bash"); // the holder's own
    await cardOf("yyyyy");
    const input = { chat_id: CLINIC, text: "Denied meanwhile" };
    called("toolu_s", input);
    ask(nora, "sssss", input);
    await cardOf("sssss");
    await pause(1200);
    const stopping = holder.stop();
    await pause(500);
    refused("toolu_s");
    await stopping;
    const isUp = async (s: Session) => {
      try {
        return (await s.control("/ready")) === "yes";
      } catch {
        return false;
      }
    };
    let next: Session | undefined;
    for (let i = 0; i < 200 && !next; i++) {
      for (const s of [nora, coach]) if (await isUp(s)) next = s;
      await pause(100);
    }
    await wa.movedTo(next!);
    holder = next!;
    // At once: the session that asked may not be back yet. It gets it then.
    await reacts(card.id, "👍");
    await until(() => answers(nora, "mmmmm").length > 0);
    expect(answers(nora, "mmmmm")).toEqual(["allow"]);
    expect(cards("mmmmm")).toHaveLength(1);
    // What the session that went away had asked itself is over, and says so.
    await until(() => edits("yyyyy").length > 0, 25000);
    expect(edits("yyyyy")[0].content.text).toContain("closed or restarted");
    // Answered on the Mac while nobody held the connection: told afterwards.
    await until(() => edits("sssss").length > 0);
    expect(edits("sssss")[0].content.text).toStartWith("☑️ *Already denied*");
  }, 90000);
});

describe("the owner writes to a session that stands still", () => {
  const wa = new SharedConnection({});
  let holder: Session;
  let nora: Session;
  beforeAll(async () => {
    const env = {
      WHATSAPP_PERMISSION_HOLD_MS: "0",
      WHATSAPP_SELF_CHAT_SESSION: "nora",
    };
    holder = await wa.join(undefined, env);
    nora = await wa.join(undefined, { ...env, WHATSAPP_SESSION_NAME: "nora" });
  }, 60000);
  afterAll(() => wa.end());

  test("a card that could not be sent goes out with the reason for the silence", async () => {
    // The fake phone refuses it, as a dropped line would.
    ask(nora, "nnnnn", { chat_id: CLINIC, text: "[refuse 1] hello" });
    await until(() =>
      holder.stderr.includes("permission_request nnnnn not sent: sending"),
    );
    expect(wa.sent().some((s) => s.content.text?.includes("[nnnnn]"))).toBe(
      false,
    );
    await wa.arrives({
      key: { remoteJid: OWN_LID, fromMe: true, id: nextId() },
      message: { conversation: "Ava?" },
    });
    await until(() =>
      wa.sent().some((s) => s.content.text?.includes("[nnnnn]")),
    );
    const card = wa.sent().find((s) => s.content.text?.includes("[nnnnn]"));
    expect(card.content.text).toStartWith(
      "⏳ *nora* asked this and I have seen no answer",
    );
    expect(card.content.text).toContain('"yes nnnnn" allows');
  }, 20000);
});

describe("beside other versions", () => {
  test("a session on an older holder says its questions do not reach the phone", async () => {
    const wa = new SharedConnection({});
    writeFileSync(join(wa.dir, ".ipc-token"), "older-token");
    writeFileSync(
      join(wa.dir, ".server.lock"),
      `${process.pid}\n${ownStartTime()}\nolder\n`,
    );
    const older = await startFakePrimary(wa.dir, "older-token");
    try {
      const nora = await wa.joinExisting("nora-id");
      expect(await nora.say("status")).toContain("do NOT reach the phone");
      ask(nora, "ppppp");
      await until(() =>
        nora.stderr.includes("permission_request ppppp not sent"),
      );
    } finally {
      await wa.end();
      older.close();
    }
  }, 40000);

  test("a session of an older version works on as before", async () => {
    const wa = new SharedConnection({});
    try {
      await wa.join();
      const older = await OlderSession.join(wa.dir);
      expect(await older.say("status")).toContain("Connected as");
      older.leave();
    } finally {
      await wa.end();
    }
  }, 40000);
});
