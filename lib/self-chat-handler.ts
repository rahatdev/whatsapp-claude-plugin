// Which session answers the owner's "Message yourself" chat
// (WHATSAPP_SELF_CHAT_SESSION). Every session on this machine shares one
// WhatsApp connection, and every inbound message used to be pushed into all
// of them, so a command to yourself could be answered as many times as there
// were sessions with the channel attached. Named, only that session is handed
// self-chat messages; the others are told to leave that chat alone.
//
// Pure functions, so the rules are tested without a server.

/** A session's name: WHATSAPP_SESSION_NAME when set, else the Claude Code
 *  agent it runs as (CLAUDE_CODE_AGENT, e.g. "nora" for a Flightdeck agent).
 *  Lower-cased and trimmed; "" when it has neither. */
export function sessionName(env: Record<string, string | undefined>): string {
  return (env.WHATSAPP_SESSION_NAME || env.CLAUDE_CODE_AGENT || "")
    .trim()
    .toLowerCase();
}

/** The configured handler's name, or null when unset (every session is
 *  handed self-chat messages, as before). */
export function selfChatHandler(
  env: Record<string, string | undefined>,
): string | null {
  const name = (env.WHATSAPP_SELF_CHAT_SESSION ?? "").trim().toLowerCase();
  return name || null;
}

/** Whether a channel notification must NOT be pushed into this session:
 *  it is a self-chat message, a handler is named, and this session is not
 *  it. Everything else (other chats, system notices) is pushed as before. */
export function withholdFromSession(
  params: unknown,
  handler: string | null,
  self: string,
): boolean {
  if (!handler || handler === self) return false;
  const meta = (params as { meta?: { self_chat?: unknown } } | null)?.meta;
  return meta?.self_chat === "true";
}

/** The instruction line for a session that is not the handler. */
export function notHandlerInstruction(handler: string): string {
  return `Your own "Message yourself" chat (messages tagged self_chat="true") is handled by the "${handler}" session, not this one. Do not reply there or act on what is waiting there, even when catch_up or unreplied lists it, unless the user at this terminal asks you to.`;
}
