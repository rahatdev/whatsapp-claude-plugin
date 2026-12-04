import { EventEmitter } from "events";
import { describe, expect, test } from "bun:test";
import { buildAckStanza } from "@whiskeysockets/baileys/lib/Utils/stanza-ack.js";
import { ackStatusStanzas } from "./status-ack";

// A <status> stanza as WhatsApp sends it (shape from the stream:error that
// names it: <ack class="status" type="media" id=...>).
const statusNode = {
  tag: "status",
  attrs: {
    id: "2AC95C470C2640C5950D9E7D01F7CC3F",
    from: "status@broadcast",
    participant: "111@lid",
    type: "media",
  },
};

function fakeSocket(send: (node: any) => Promise<void>) {
  const ws = new EventEmitter();
  return { ws, sendMessageAck: send };
}

describe("ackStatusStanzas", () => {
  test("a <status> stanza is acked", async () => {
    const acked: any[] = [];
    const sock = fakeSocket(async (n) => {
      acked.push(n);
    });
    ackStatusStanzas(sock, () => {});
    // Baileys emits `CB:<tag>` for every top-level stanza.
    expect(sock.ws.emit("CB:status", statusNode)).toBe(true);
    await Promise.resolve();
    expect(acked).toEqual([statusNode]);
  });

  test("other stanzas are left to Baileys", () => {
    const acked: any[] = [];
    const sock = fakeSocket(async (n) => {
      acked.push(n);
    });
    ackStatusStanzas(sock, () => {});
    sock.ws.emit("CB:message", { tag: "message", attrs: { id: "x" } });
    sock.ws.emit("CB:receipt", { tag: "receipt", attrs: { id: "y" } });
    expect(acked).toEqual([]);
  });

  test("a failed ack is reported, not thrown", async () => {
    const errors: unknown[] = [];
    const sock = fakeSocket(async () => {
      throw new Error("socket closed");
    });
    ackStatusStanzas(sock, (e) => errors.push(e));
    sock.ws.emit("CB:status", statusNode);
    await new Promise((r) => setTimeout(r, 0));
    expect(String(errors[0])).toContain("socket closed");
  });

  test("Baileys' ack for it is the one the server asks for", () => {
    // The server's complaint is <ack class="status" type="media" id=...>:
    // the ack Baileys builds for the stanza must carry the same three.
    const ack = buildAckStanza(statusNode, undefined, "me@s.whatsapp.net");
    expect(ack.tag).toBe("ack");
    expect(ack.attrs).toMatchObject({
      class: "status",
      type: "media",
      id: statusNode.attrs.id,
      to: "status@broadcast",
    });
  });
});
