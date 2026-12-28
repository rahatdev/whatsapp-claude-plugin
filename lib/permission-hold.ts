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

/** The start of the text a cut-off preview shows, if any. */
function previewText(inputPreview: string): string | undefined {
  const raw = inputPreview.match(/"text"\s*:\s*"((?:[^"\\]|\\.)*)/s)?.[1];
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(`"${raw.replace(/\n/g, " ")}"`);
  } catch {
    return raw;
  }
}
const folded = (s: string) => s.replace(/\s+/g, " ").trim();

/** Whether a call of `toolName` (the bare name this server registered, such
 *  as "reply") with `args` is the call a request for `requestTool` (Claude
 *  Code's full name, such as "mcp__plugin_whatsapp-channel_whatsapp__reply")
 *  was asking about. It has to be that call and not one like it, or a question
 *  that is still open would be dropped as answered. */
export function callMatchesRequest(
  requestTool: string,
  inputPreview: string,
  toolName: string,
  args: unknown,
): boolean {
  if (requestTool !== toolName && !requestTool.endsWith(`__${toolName}`)) {
    return false;
  }
  if (previewArgs(inputPreview)) return sameCall(inputPreview, args ?? {});
  // Cut short, by a Claude Code before 2.1.211: what it does show has to fit.
  const { chat_id, text } = (args ?? {}) as Record<string, unknown>;
  const chat = previewChatId(inputPreview);
  if (chat !== undefined && chat !== chat_id) return false;
  const start = previewText(inputPreview);
  return (
    start === undefined ||
    (typeof text === "string" &&
      folded(text).startsWith(folded(start.replace(/(…|\.\.\.)$/, ""))))
  );
}

type Held = {
  requestId: string;
  tool: string;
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
      preview: inputPreview,
      timer: setTimeout(() => {
        this.held = this.held.filter((h) => h !== entry);
        send();
      }, this.holdMs),
    };
    this.held.push(entry);
  }

  /** A tool call reached this server: drop the oldest held request it
   *  answers. Returns that request's id, or undefined when none matched.
   *  `isCall` knows better, when it does: whether a request is about this very
   *  call. Undefined when it cannot tell. */
  toolRan(
    toolName: string,
    args: unknown,
    isCall: (requestId: string) => boolean | undefined = () => undefined,
  ): string | undefined {
    const i = this.held.findIndex(
      (h) =>
        isCall(h.requestId) ??
        callMatchesRequest(h.tool, h.preview, toolName, args),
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
