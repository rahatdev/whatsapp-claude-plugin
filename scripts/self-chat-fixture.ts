// The note-to-self fixture shared by self-chat.test.ts and
// self-chat-trigger.test.ts: the linked device IS the owner's own number, so
// everything the owner types in "Message yourself" reaches the server as
// fromMe. Spawns the real server.ts with Baileys' socket swapped for a fake
// one (a preload replaces the module, the way cloud-server.test.ts replaces
// Graph), so the whole inbound path runs: messages.upsert, the fromMe branch,
// gate, media download, the whisper script, the message log and the MCP
// notification Claude would see.
//
// Call startSelfChatServer() at the top level of a test file: it registers
// the beforeAll/afterAll that spawn and stop the server.

import { cleanEnv } from "./ipc-test-helpers";
import { afterAll, beforeAll, expect } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const pause = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
export async function until(check: () => boolean, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await pause(25);
  expect(check()).toBe(true);
}

export const OWN_PHONE = "15550001111@s.whatsapp.net";
// The self-chat arrives under the owner's own @lid on a current account.
export const OWN_LID = "99990001111@lid";
export const CONTACT = "15550002222@s.whatsapp.net";

const BAILEYS = require.resolve("@whiskeysockets/baileys");

// The fake socket. Every send is appended to fake-sent.jsonl and its echo is
// emitted the way Baileys schedules it (Socket/messages-send.js): an "append"
// upsert of the full message queued on process.nextTick once the awaited
// relay is done. Under Bun that tick runs BEFORE the caller's
// `await sendMessage` continuation (Node runs it after), so this is the
// earliest the real echo can arrive; Baileys' own mutex and event buffer only
// ever push it later. A fake that emitted later would let an echo whose id
// was recorded only after the send pass by luck.
export const PRELOAD = `
import { plugin } from "bun";
import { appendFileSync, readFileSync } from "node:fs";
const real = await import(${JSON.stringify(BAILEYS)});
const SENT = process.env.FAKE_WA_SENT;
let current;
let refused = 0;
let n = 0;
// What WhatsApp says about a number, by number, out of a file the test writes:
// { found: what onWhatsApp returns, profile: what getBusinessProfile returns,
//   fails: either throws, slow: milliseconds before the profile comes }.
function saysAbout(number) {
  appendFileSync(SENT, JSON.stringify({ jid: number, content: { lookup: true } }) + "\\n");
  const says = JSON.parse(readFileSync(process.env.FAKE_WA_NUMBERS, "utf8"))[number] ?? { found: [] };
  if (says.fails) throw new Error("Connection Closed");
  return says;
}
function makeFakeSocket() {
  const listeners = new Map();
  const ev = {
    on(name, fn) { (listeners.get(name) ?? listeners.set(name, []).get(name)).push(fn); },
    off(name, fn) { listeners.set(name, (listeners.get(name) ?? []).filter((f) => f !== fn)); },
    removeAllListeners(name) { listeners.delete(name); },
    emit(name, data) { for (const fn of listeners.get(name) ?? []) fn(data); },
  };
  const target = {
    ev,
    user: { id: "15550001111:12@s.whatsapp.net", lid: "99990001111:12@lid", name: "Owner" },
    ws: { on() {}, off() {}, close() {} },
    resyncAppState: undefined,
    async sendMessage(jid, content, options = {}) {
      const id = options?.messageId ?? "FAKESENT" + ++n;
      // "[refuse N]" in the text: the first N tries fail, like a dropped line.
      const refuse = "text" in content && Number(/\\[refuse (\\d+)\\]/.exec(content.text)?.[1]);
      if (refuse && ++refused <= refuse) throw new Error("Connection Closed");
      const message = "text" in content
        ? { conversation: content.text }
        : "react" in content
          ? { reactionMessage: { key: content.react.key, text: content.react.text } }
          : { documentMessage: { fileName: "file" } };
      const full = { key: { remoteJid: jid, fromMe: true, id }, message, messageTimestamp: Math.floor(Date.now() / 1000) };
      // The relay (a socket write, so a macrotask) is awaited before the echo
      // is scheduled, as in Baileys.
      await new Promise((r) => setTimeout(r, 1));
      // Media is read to its end, as Baileys does to encrypt it: a buffer, or a
      // stream for a large file.
      const kind = ["document", "video", "image", "audio"].find((k) => k in content);
      let media;
      if (kind) {
        const from = content[kind];
        let bytes = 0;
        let head = "";
        for await (const part of Buffer.isBuffer(from) ? [from] : from.stream) {
          if (!head) head = part.subarray(0, 40).toString("latin1");
          bytes += part.length;
        }
        media = { kind, bytes, head, streamed: !Buffer.isBuffer(from), fileName: content.fileName, mimetype: content.mimetype };
      }
      appendFileSync(SENT, JSON.stringify({ jid, id, ...(options?.quoted ? { quoted: options.quoted.key?.id } : {}), content: "text" in content ? { text: content.text, ...(content.edit ? { edit: content.edit.id } : {}) } : "react" in content ? { react: content.react.text, to: content.react.key?.id } : { other: true, ...(media ? { media } : {}) } }) + "\\n");
      // "[early echo]" in the text: the echo is handled before sendMessage
      // even returns, the extreme of the ordering above. Only an id recorded
      // before the send can recognise it.
      if ("text" in content && content.text.includes("[early echo]"))
        ev.emit("messages.upsert", { messages: [full], type: "append" });
      else
        process.nextTick(() => {
          ev.emit("messages.upsert", { messages: [full], type: "append" });
          // Baileys processes its own reaction like any other and emits
          // messages.reaction with the reaction message's own key.
          if ("react" in content)
            ev.emit("messages.reaction", [{ reaction: { text: content.react.text, key: full.key }, key: content.react.key }]);
        });
      return full;
    },
    async sendPresenceUpdate(type, jid) {
      appendFileSync(SENT, JSON.stringify({ jid, content: { presence: type } }) + "\\n");
    },
    async readMessages(keys) {
      appendFileSync(SENT, JSON.stringify({ jid: keys[0]?.remoteJid, content: { read: keys[0]?.id } }) + "\\n");
    },
    async onWhatsApp(number) { return saysAbout(number).found; },
    async getBusinessProfile(number) {
      const { profile, slow } = saysAbout(number);
      if (slow) await new Promise((r) => setTimeout(r, slow));
      return profile;
    },
    // { "<lid>": { pn: "<phone id>" } } in the same file.
    signalRepository: { lidMapping: { async getPNForLID(lid) {
      return JSON.parse(readFileSync(process.env.FAKE_WA_NUMBERS, "utf8"))[lid]?.pn;
    } } },
    async groupFetchAllParticipating() { return {}; },
    async updateMediaMessage(m) { return m; },
    end() {},
  };
  current = new Proxy(target, {
    get(t, p) {
      if (p in t) return t[p];
      if (p === "then") return undefined;
      return async () => undefined;
    },
  });
  return current;
}
plugin({
  name: "fake-baileys",
  setup(build) {
    build.module("@whiskeysockets/baileys", () => ({
      loader: "object",
      exports: {
        ...real,
        default: makeFakeSocket,
        makeWASocket: makeFakeSocket,
        fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
        // The "media" is the url field's text, so the fake whisper script can
        // decide per message whether to succeed.
        downloadMediaMessage: async (msg) => {
          const c = msg.message ?? {};
          const part = c.audioMessage ?? c.imageMessage ?? c.documentMessage ?? {};
          // NODOWNLOAD in the url: the download itself fails.
          if (String(part.url).includes("NODOWNLOAD")) throw new Error("media gone");
          return Buffer.from(String(part.url ?? "media"));
        },
      },
    }));
  },
});
Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.FAKE_WA_PORT),
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/ready") return new Response(current ? "yes" : "no");
    // Baileys' own reviver: a poll vote's sealed bytes have to arrive as bytes.
    const body = JSON.parse(await req.text(), real.BufferJSON.reviver);
    if (url.pathname === "/open") current.ev.emit("connection.update", { connection: "open" });
    if (url.pathname === "/close") current.ev.emit("connection.update", { connection: "close", lastDisconnect: { error: { output: { statusCode: 408 } } } });
    if (url.pathname === "/upsert") current.ev.emit("messages.upsert", body);
    if (url.pathname === "/reaction") current.ev.emit("messages.reaction", body);
    return new Response("ok");
  },
});
`;

// Stands in for ~/whisper-transcribe.sh. The audio file holds the fake
// download's bytes: anything containing FAIL exits non-zero, SLOW takes two
// seconds, and the rest is "transcribed" by echoing it back verbatim.
export const WHISPER = `#!/bin/sh
body=$(cat "$1")
case "$body" in *FAIL*) echo "model crashed" >&2; exit 1 ;; esac
case "$body" in *SLOW*) sleep 2 ;; esac
echo "$body"
`;

export type SelfChatServerOptions = {
  /** Extra environment for the server, e.g. WHATSAPP_SELF_CHAT_TRIGGER. */
  env?: Record<string, string>;
  /** Fields merged over the fixture's access.json. */
  access?: Record<string, unknown>;
};

export function startSelfChatServer(options: SelfChatServerOptions = {}) {
  let dir = "";
  let sentLog = "";
  let port = 0;
  let child: ReturnType<typeof spawn>;
  let stderr = "";
  const replies = new Map<number, any>();
  const notifications: any[] = [];
  let nextCall = 10;

  function send(value: unknown) {
    child.stdin!.write(JSON.stringify(value) + "\n");
  }
  async function tool(name: string, args: unknown = {}): Promise<any> {
    const id = ++nextCall;
    send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    await until(() => replies.has(id));
    return replies.get(id).result;
  }
  const toolText = (result: any): string =>
    result.content.map((item: any) => item.text ?? "").join("\n");
  async function control(path: string, body: unknown = {}) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    return res.text();
  }
  const now = () => Math.floor(Date.now() / 1000);
  async function reaction(body: unknown) {
    await control("/reaction", body);
  }
  async function upsert(message: Record<string, unknown>, type = "notify") {
    await control("/upsert", {
      type,
      messages: [{ messageTimestamp: now(), pushName: "Owner", ...message }],
    });
  }
  const loggedLines = (): any[] => {
    const path = join(dir, "messages.jsonl");
    return existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  };
  const sends = (): any[] =>
    existsSync(sentLog)
      ? readFileSync(sentLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const channelNotes = () =>
    notifications.filter((n) => n.method === "notifications/claude/channel");
  const noteFor = (id: string) =>
    channelNotes().find((n) => n.params?.meta?.message_id === id);
  // Settles anything in flight (the whisper script, the echo of a send) before
  // a test asserts that something did NOT happen.
  const settle = () => pause(700);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "wa-self-chat-"));
    sentLog = join(dir, "fake-sent.jsonl");
    const preload = join(dir, "fake-baileys.ts");
    writeFileSync(preload, PRELOAD);
    const home = join(dir, "home");
    mkdirSync(home);
    writeFileSync(join(home, "whisper-transcribe.sh"), WHISPER);
    chmodSync(join(home, "whisper-transcribe.sh"), 0o755);
    writeFileSync(
      join(dir, "access.json"),
      JSON.stringify({
        dmPolicy: "allowlist",
        // The note-to-self setup: permission requests go to the owner's own
        // chat. Without this, ownerStamp keeps the first allowlisted contact.
        allowFrom: [CONTACT, OWN_PHONE],
        owner: OWN_PHONE,
        groups: {},
        pending: {},
        ...options.access,
      }),
    );
    const reserve = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("x"),
    });
    port = reserve.port;
    reserve.stop(true);
    const env = { ...cleanEnv() };
    for (const key of Object.keys(env))
      if (
        key.startsWith("WHATSAPP_") ||
        key.endsWith("TRANSCRIPTION_PROVIDER") ||
        // A session's name (see lib/self-chat-handler.ts) must come from the
        // test, not from whatever agent happens to run the suite.
        key === "CLAUDE_CODE_AGENT"
      )
        delete env[key];
    child = spawn(
      "bun",
      ["--preload", preload, join(import.meta.dir, "..", "server.ts")],
      {
        env: {
          ...env,
          HOME: home,
          WHATSAPP_STATE_DIR: dir,
          WHATSAPP_TRANSCRIPTION_PROVIDER: "local",
          WHATSAPP_QUIET: "1",
          // Typing at pickup only: the kept-up loop re-sends "composing" every
          // 8s while a message waits, and the fake records presence, so a
          // "nothing was sent" check would depend on how fast a file runs.
          WHATSAPP_TYPING_MAX_MINUTES: "0",
          FAKE_WA_PORT: String(port),
          FAKE_WA_SENT: sentLog,
          ...options.env,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    child.stderr!.on("data", (data) => {
      stderr += data;
    });
    let partial = "";
    child.stdout!.on("data", (data) => {
      partial += data.toString();
      const lines = partial.split("\n");
      partial = lines.pop()!;
      for (const line of lines) {
        const value = JSON.parse(line);
        if (typeof value.id === "number") replies.set(value.id, value);
        else notifications.push(value);
      }
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "self-chat-fixture", version: "1" },
      },
    });
    await until(() => replies.has(1));
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await until(() => stderr.includes("whatsapp channel: starting"));
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        if ((await control("/ready")) === "yes") break;
      } catch {}
      await pause(50);
    }
    await control("/open");
    await until(() => stderr.includes("permission requests go to"));
  }, 30000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        pause(3000),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  return {
    send,
    tool,
    toolText,
    upsert,
    reaction,
    now,
    loggedLines,
    sends,
    channelNotes,
    noteFor,
    settle,
    notifications,
    stderr: () => stderr,
    stateDir: () => dir,
    instructions: (): string => replies.get(1)?.result?.instructions ?? "",
  };
}
