import { createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { encode, IPC_HELLO_ID, ipcSocketPath, LineBuffer } from "./ipc";
import { processLstart } from "../lib/start-time";

// Lock line 2 for this test process, so a planted lock names it as the live
// holder a spawned server.ts must treat as a real, unbeatable primary. The
// rigs here write only lines 1-3, the pre-0.27.3 form; on Linux that is the
// legacy path of acquireSingletonLock(), while scripts/server-conflict.test.ts
// plants the current 4-line form.
export function ownStartTime(): string {
  const start = processLstart(process.pid);
  if (typeof start !== "string") throw new Error(`own lstart: ${start}`);
  return start;
}

/** This process's environment without what a session gives its own server. Run
 *  inside one, the tests would otherwise hand their servers its session, its
 *  folder and its WHATSAPP_ROUTES_FILE, and pass or fail with that file. */
export function cleanEnv(): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("WHATSAPP_") &&
        key !== "CLAUDE_CODE_SESSION_ID" &&
        key !== "CLAUDE_PROJECT_DIR",
    ),
  );
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A fake primary that speaks the real protocol: acks a matching hello, then
// answers every `call` with a recognizable CallToolResult so a test can prove
// the reply actually crossed the socket, round trip. `notifyAfterHello`
// optionally pushes one unprompted `notify` frame right after the hello ack,
// the same way a real primary broadcasts an inbound message to an
// already-connected secondary. Unlike a plain srv.close() (which only stops
// accepting NEW connections - the existing one to the child stays open until
// something ends it), the returned `close()` also destroys every socket this
// fixture has accepted, so a test can simulate a hard-killed primary dropping
// the child's live connection.
export function startFakePrimary(
  dir: string,
  token: string,
  notifyAfterHello?:
    { method: string; params: unknown } | { method: string; params: unknown }[],
): Promise<{ close(): void }> {
  const path = ipcSocketPath(resolve(dir));
  const sockets = new Set<Socket>();
  const srv = createServer((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.setEncoding("utf8");
    const buf = new LineBuffer();
    let authed = false;
    s.on("error", () => s.destroy());
    s.on("data", (chunk: string) => {
      for (const msg of buf.push(chunk)) {
        if (!authed) {
          if (msg.type !== "hello" || msg.token !== token) {
            s.destroy();
            return;
          }
          authed = true;
          s.write(encode({ type: "result", id: IPC_HELLO_ID, result: "ok" }));
          for (const frame of [notifyAfterHello ?? []].flat())
            s.write(encode({ type: "notify", ...frame }));
          continue;
        }
        if (msg.type === "call") {
          s.write(
            encode({
              type: "result",
              id: msg.id,
              result: {
                content: [{ type: "text", text: `relayed:${msg.name}` }],
              },
            }),
          );
        }
      }
    });
  });
  return new Promise((res) =>
    srv.listen(path, () =>
      res({
        close() {
          srv.close();
          for (const s of sockets) s.destroy();
        },
      }),
    ),
  );
}
