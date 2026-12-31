// Several sessions on ONE WhatsApp connection, the way they really run: each
// is its own server.ts process on the same state directory, the first holds
// the connection (a fake one, see self-chat-fixture.ts) and the rest relay
// through it. For the rules about which session is handed what.

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  aesEncryptGCM,
  BufferJSON,
  hmacSign,
  proto,
} from "@whiskeysockets/baileys";
import { optionHash } from "../lib/polls";
import { encode, IPC_HELLO_ID, ipcSocketPath, LineBuffer } from "./ipc";
import { OWN_PHONE, pause, PRELOAD, until, WHISPER } from "./self-chat-fixture";

const SERVER = join(import.meta.dir, "..", "server.ts");

function freePort(): number {
  const reserve = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("x"),
  });
  const { port } = reserve;
  reserve.stop(true);
  return port!;
}

export const textOf = (result: any): string =>
  (result?.content ?? []).map((item: any) => item.text ?? "").join("\n");

/** One session: a real server.ts, driven over stdio like a real MCP client. */
export class Session {
  stderr = "";
  instructions = "";
  readonly notifications: any[] = [];
  private readonly replies = new Map<number, any>();
  private nextId = 10;

  constructor(
    readonly child: ChildProcess,
    readonly port: number,
  ) {
    child.stderr!.on("data", (data) => (this.stderr += data));
    let partial = "";
    child.stdout!.on("data", (data) => {
      partial += data.toString();
      const lines = partial.split("\n");
      partial = lines.pop()!;
      for (const line of lines) {
        const value = JSON.parse(line);
        if (typeof value.id === "number") this.replies.set(value.id, value);
        else this.notifications.push(value);
      }
    });
  }

  send(value: unknown): void {
    this.child.stdin!.write(JSON.stringify(value) + "\n");
  }

  async start(): Promise<this> {
    this.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "shared-connection-fixture", version: "1" },
      },
    });
    await until(() => this.replies.has(1), 30000);
    this.instructions = this.replies.get(1).result.instructions;
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return this;
  }

  async call(name: string, args: unknown = {}, ms = 15000): Promise<any> {
    const id = ++this.nextId;
    this.send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    await until(() => this.replies.has(id), ms);
    return this.replies.get(id).result;
  }

  async say(name: string, args: unknown = {}, ms?: number): Promise<string> {
    return textOf(await this.call(name, args, ms));
  }

  /** The channel notification for a message id, if this session got one. */
  noteFor(id: string): any {
    return this.notes().find((n) => n.params.meta.message_id === id);
  }

  notes(): any[] {
    return this.notifications.filter(
      (n) =>
        n.method === "notifications/claude/channel" &&
        n.params?.meta?.chat_id !== "system",
    );
  }

  async control(path: string, body: unknown = {}): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      method: "POST",
      body: JSON.stringify(body, BufferJSON.replacer),
    });
    return res.text();
  }

  /** Waits until this session holds the (fake) connection, and opens it.
   *  `line` is the last thing it says about that. */
  async connected(line = "permission requests go to"): Promise<this> {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try {
        if ((await this.control("/ready")) === "yes") break;
      } catch {}
      await pause(50);
    }
    await this.control("/open");
    await until(() => this.stderr.includes(line));
    return this;
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const gone = new Promise((done) => this.child.once("exit", done));
    this.child.kill("SIGTERM");
    await Promise.race([gone, pause(5000)]);
    if (this.child.exitCode === null) this.child.kill("SIGKILL");
  }
}

/** A session of a version before group routes: it says the token and nothing
 *  else, and passes on whatever it is sent. */
export class OlderSession {
  readonly received: any[] = [];
  private readonly results = new Map<string, any>();
  private next = 0;
  private constructor(private readonly socket: Socket) {}

  /** `hello` adds to what it says, for a session that names something odd. */
  static async join(
    dir: string,
    hello: Record<string, unknown> = {},
  ): Promise<OlderSession> {
    const socket = connect(ipcSocketPath(resolve(dir)));
    socket.setEncoding("utf8");
    const session = new OlderSession(socket);
    const buf = new LineBuffer();
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      for (const msg of buf.push(chunk)) {
        if (msg.type === "result") session.results.set(msg.id, msg.result);
        if (msg.type === "notify") session.received.push(msg);
      }
    });
    const token = readFileSync(join(dir, ".ipc-token"), "utf8").trim();
    socket.write(encode({ type: "hello", token, ...hello }));
    await until(() => session.results.has(IPC_HELLO_ID));
    return session;
  }

  noteFor(id: string): any {
    return this.received.find((n) => n.params?.meta?.message_id === id);
  }

  async say(name: string, args: Record<string, unknown> = {}, ms = 15000) {
    const id = `older-${++this.next}`;
    this.socket.write(encode({ type: "call", id, name, args }));
    await until(() => this.results.has(id), ms);
    return textOf(this.results.get(id));
  }

  leave(): void {
    this.socket.destroy();
  }
}

export class SharedConnection {
  /** Holds everything; files to send live here, outside the state directory. */
  readonly root = mkdtempSync(join(tmpdir(), "wa-shared-"));
  /** The channel's state directory, which every session shares. */
  readonly dir = join(this.root, "state");
  readonly routesFile = join(this.root, "elsewhere", "routes.json");
  private readonly home = join(this.root, "home");
  private readonly preload = join(this.dir, "fake-baileys.ts");
  private readonly sentLog = join(this.dir, "fake-sent.jsonl");
  private readonly numbersFile = join(this.root, "fake-numbers.json");
  private readonly sessions: Session[] = [];
  private connection: Session | undefined;

  constructor(access: Record<string, unknown>) {
    mkdirSync(this.dir);
    mkdirSync(this.home);
    mkdirSync(join(this.root, "elsewhere"));
    writeFileSync(this.preload, PRELOAD);
    writeFileSync(join(this.home, "whisper-transcribe.sh"), WHISPER);
    chmodSync(join(this.home, "whisper-transcribe.sh"), 0o755);
    writeFileSync(
      join(this.dir, "access.json"),
      JSON.stringify({
        dmPolicy: "allowlist",
        allowFrom: [OWN_PHONE],
        owner: OWN_PHONE,
        groups: {},
        pending: {},
        ...access,
      }),
    );
  }

  /** What WhatsApp answers about each number (self-chat-fixture.ts). */
  whatsAppSays(numbers: Record<string, unknown>): void {
    writeFileSync(this.numbersFile, JSON.stringify(numbers));
  }

  /** Replaces the routes file whole, as its writer does. */
  route(routes: Record<string, unknown>): void {
    this.writeRoutes(JSON.stringify({ version: 1, routes }));
  }
  writeRoutes(raw: string): void {
    writeFileSync(this.routesFile + ".tmp", raw);
    renameSync(this.routesFile + ".tmp", this.routesFile);
  }

  /** Starts a session. `id` gives it both variables; without one it has
   *  neither, like a session started by hand. */
  async join(id?: string, env: Record<string, string> = {}): Promise<Session> {
    const session = await this.start(id, env);
    if (!this.connection)
      this.connection = await session.connected(
        env.WHATSAPP_ACCESS_MODE === "static" ? "connected as" : undefined,
      );
    else await relaying(session);
    return session;
  }

  /** The same, on a connection something else already holds (a stand-in for
   *  an older version). */
  async joinExisting(
    id: string,
    env: Record<string, string> = {},
  ): Promise<Session> {
    const session = await this.start(id, env);
    await relaying(session);
    return session;
  }

  private async start(
    id: string | undefined,
    env: Record<string, string>,
  ): Promise<Session> {
    const clean: Record<string, string | undefined> = { ...process.env };
    for (const key of Object.keys(clean))
      if (
        key.startsWith("WHATSAPP_") ||
        key.startsWith("CLAUDE_") ||
        key.endsWith("TRANSCRIPTION_PROVIDER")
      )
        delete clean[key];
    const port = freePort();
    const child = spawn("bun", ["--preload", this.preload, SERVER], {
      env: {
        ...clean,
        HOME: this.home,
        WHATSAPP_STATE_DIR: this.dir,
        WHATSAPP_TRANSCRIPTION_PROVIDER: "local",
        WHATSAPP_QUIET: "1",
        WHATSAPP_TYPING_MAX_MINUTES: "0",
        FAKE_WA_PORT: String(port),
        FAKE_WA_SENT: this.sentLog,
        FAKE_WA_NUMBERS: this.numbersFile,
        ...(id
          ? { WHATSAPP_SESSION_ID: id, WHATSAPP_ROUTES_FILE: this.routesFile }
          : {}),
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const session = new Session(child, port);
    this.sessions.push(session);
    return session.start();
  }

  /** After the connection moved: who holds it now. */
  async movedTo(session: Session): Promise<void> {
    this.connection = await session.connected();
  }

  now = () => Math.floor(Date.now() / 1000);

  /** Something arrives from WhatsApp. */
  async arrives(
    message: Record<string, unknown>,
    type: "notify" | "append" = "notify",
  ): Promise<void> {
    await this.connection!.control("/upsert", {
      type,
      messages: [{ messageTimestamp: this.now(), pushName: "Pat", ...message }],
    });
  }

  logged(): any[] {
    return readLines(join(this.dir, "messages.jsonl"));
  }
  sent(): any[] {
    return readLines(this.sentLog);
  }

  async end(): Promise<void> {
    await Promise.all(this.sessions.map((s) => s.stop()));
    rmSync(this.root, { recursive: true, force: true });
  }
}

const relaying = (session: Session) =>
  until(() => session.stderr.includes("ipc: connected to primary"), 30000);

function readLines(path: string): any[] {
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

// What a voter's phone does (see lib/polls.test.ts).
export function sealVote(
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
