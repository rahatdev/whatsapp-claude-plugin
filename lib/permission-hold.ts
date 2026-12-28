// Hold a permission request briefly before relaying it to WhatsApp, and drop
// it if the tool runs in the meantime.
//
// Claude Code sends notifications/claude/channel/permission_request at the
// same moment it runs the session's PermissionRequest hooks. When a hook
// approves the call at once (Flightdeck's self-chat hook approves a session's
// replies to the owner's own chat), the relay still reached the phone: a
// "Permission request" card for a call that had already gone through, ahead
// of nearly every reply. Claude Code sends no "resolved elsewhere" notice, but
// an approved call runs immediately, and it runs through this same server.
// So the card waits a moment, and a call of the same tool (to the same chat,
// when the request names one) in that window means it was approved here.
//
// A request nobody approves is still always relayed, only that much later.

import { previewArgs } from "./permission-card";
import { sameCall } from "./transcript";

/** How long a request waits before it is relayed. */
export const DEFAULT_PERMISSION_HOLD_MS = 3000;

/** The hold in ms from WHATSAPP_PERMISSION_HOLD_MS, else the default.
 *  0 relays at once, as before. */
export function permissionHoldMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PERMISSION_HOLD_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0
    ? Math.min(n, 60_000)
    : DEFAULT_PERMISSION_HOLD_MS;
}

/** The chat a request's input preview names, if any. The preview is the
 *  call's JSON arguments, possibly cut short. */
export function previewChatId(inputPreview: string): string | undefined {
  return inputPreview.match(/"chat_id"\s*:\s*"([^"]+)"/)?.[1];
}

/** Whether a call of `toolName` (the bare name this server registered, such
 *  as "reply") with `args` is the call a request for `requestTool` (Claude
 *  Code's full name, such as "mcp__plugin_whatsapp-channel_whatsapp__reply")
 *  was asking about. */
export function callMatchesRequest(
  requestTool: string,
  requestChatId: string | undefined,
  toolName: string,
  args: unknown,
  requestPreview = "",
): boolean {
  if (requestTool !== toolName && !requestTool.endsWith(`__${toolName}`)) {
    return false;
  }
  // The whole call is shown: then it has to be that call, not another one to
  // the same chat, or a question still open would be dropped as answered.
  if (previewArgs(requestPreview))
    return sameCall(requestPreview, (args ?? {}) as Record<string, unknown>);
  if (requestChatId === undefined) return true;
  const chat = (args as { chat_id?: unknown } | null | undefined)?.chat_id;
  return typeof chat === "string" && chat === requestChatId;
}

type Held = {
  requestId: string;
  tool: string;
  chatId: string | undefined;
  preview: string;
  timer: ReturnType<typeof setTimeout>;
};

/** The requests waiting to be relayed, oldest first. */
export class PermissionHold {
  private held: Held[] = [];

  constructor(private readonly holdMs: number) {}

  /** Relay `send` after the hold unless a matching call runs first. */
  hold(
    requestId: string,
    tool: string,
    inputPreview: string,
    send: () => void,
  ): void {
    if (this.holdMs <= 0) {
      send();
      return;
    }
    const entry: Held = {
      requestId,
      tool,
      chatId: previewChatId(inputPreview),
      preview: inputPreview,
      timer: setTimeout(() => {
        this.held = this.held.filter((h) => h !== entry);
        send();
      }, this.holdMs),
    };
    this.held.push(entry);
  }

  /** A tool call reached this server: drop the oldest held request it
   *  answers. Returns that request's id, or undefined when none matched. */
  toolRan(toolName: string, args: unknown): string | undefined {
    const i = this.held.findIndex((h) =>
      callMatchesRequest(h.tool, h.chatId, toolName, args, h.preview),
    );
    if (i < 0) return undefined;
    const [entry] = this.held.splice(i, 1);
    clearTimeout(entry.timer);
    return entry.requestId;
  }

  /** How many requests are waiting. */
  get size(): number {
    return this.held.length;
  }
}
