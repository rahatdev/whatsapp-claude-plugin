// Ack WhatsApp's top-level <status> stanzas, which Baileys 7.0.0-rc14 does
// not handle (WhiskeySockets/Baileys#2858).
//
// WhatsApp now delivers contacts' status updates as their own <status>
// stanza. Baileys has no handler for it, so it is never acked. The server
// then holds back every later stanza for this linked device, live messages
// included, and 50 minutes after the connection opened it ends the stream
// with `stream:error <ack class="status">`. On reconnect it hands the same
// status back, so the connection looks open but stays deaf: messages only
// arrive as offline backlog after each 50-minute drop, and backlog is never
// pushed into a session.
//
// Acking the stanza is all the server wants. The plugin never reads statuses
// (status@broadcast is dropped in handleMessage), so nothing else is done
// with it.

/** The part of a Baileys socket this needs. */
export interface StatusAckSocket {
  ws: { on(event: string, listener: (node: any) => void): unknown };
  sendMessageAck(node: any): Promise<void>;
}

/** Ack every <status> stanza the socket receives. Call once per socket,
 *  right after makeWASocket and before any await, so the first stanza of the
 *  connection is already covered. */
export function ackStatusStanzas(
  sock: StatusAckSocket,
  onError: (err: unknown) => void,
): void {
  sock.ws.on("CB:status", (node) => {
    sock.sendMessageAck(node).catch(onError);
  });
}
