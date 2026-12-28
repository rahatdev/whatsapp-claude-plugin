// Messages that are neither text nor a file: a contact card, a place, a poll,
// and every kind this plugin has no reader for. They used to vanish without a
// word, which the sender cannot see and the owner cannot guess.
//
// Typed structurally, like lib/inbound-message.ts, so it is testable without
// Baileys.

import { safeName } from "./sanitize";

// Kinds that say nothing to a reader: a reaction, an edit, a delete, keys and
// device bookkeeping, a vote (it has its own path), the header an album sends
// ahead of its photos. Silence is right for these; everything else is named.
const NOT_CONTENT = new Set([
  "messageContextInfo",
  "contextInfo",
  "senderKeyDistributionMessage",
  "fastRatchetKeySenderKeyDistributionMessage",
  "protocolMessage",
  "deviceSentMessage",
  "reactionMessage",
  "encReactionMessage",
  "editedMessage",
  "pollUpdateMessage",
  "pollResultSnapshotMessage",
  "pollResultSnapshotMessageV3",
  "keepInChatMessage",
  "pinInChatMessage",
  "encEventResponseMessage",
  "encCommentMessage",
  "eventCoverImage",
  "scheduledCallEditMessage",
  "secretEncryptedMessage",
  "albumMessage",
  "expectedImageCount",
  "expectedVideoCount",
  "stickerSyncRmrMessage",
  "messageHistoryBundle",
  "messageHistoryNotice",
  "limitSharingMessage",
  "statusMentionMessage",
  "groupStatusMentionMessage",
  "statusNotificationMessage",
  "botInvokeMessage",
  "call",
  "chat",
]);

// Kinds whose own name says nothing.
const NAMES: Record<string, string> = {
  ptvMessage: "video note",
  callLogMesssage: "call",
  lottieStickerMessage: "animated sticker",
  placeholderMessage: "one WhatsApp shows only on the phone",
};

const one = (s: unknown, max = 200): string =>
  typeof s === "string"
    ? (safeName(s) ?? "").replace(/\s+/g, " ").trim().slice(0, max)
    : "";

/** The numbers in a vCard. `waid=` is the WhatsApp number behind a TEL line,
 *  and the form everything else here uses; the line's own value otherwise. */
export function vcardNumbers(vcard: string): string[] {
  const out: string[] = [];
  // A long line is folded onto the next with a leading space (RFC 6350).
  for (const line of vcard.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    const m = /^(?:[\w-]+\.)?TEL([^:]*):(.*)$/i.exec(line.trim());
    if (!m) continue;
    const waid = /waid=(\d{5,20})/i.exec(m[1]!)?.[1];
    const number = waid ? `+${waid}` : one(m[2]!.replace(/^tel:/i, ""), 40);
    if (number && !out.includes(number)) out.push(number);
  }
  return out;
}

function contact(c: any): string {
  const vcard = typeof c?.vcard === "string" ? c.vcard : "";
  const name =
    one(c?.displayName) ||
    one(/^FN[^:]*:(.*)$/im.exec(vcard)?.[1]) ||
    "no name";
  const numbers = vcardNumbers(vcard).slice(0, 10);
  return `${name}: ${numbers.join(", ") || "no number"}`;
}

/** What a message that is neither text nor a file says, or "" when it is not
 *  a message to anyone. */
export function describeOther(
  message: Record<string, any> | null | undefined,
): string {
  if (!message) return "";
  if (message.contactMessage)
    return `[Contact card] ${contact(message.contactMessage)}`;
  if (message.contactsArrayMessage) {
    const all: any[] = message.contactsArrayMessage.contacts ?? [];
    const more = all.length > 50 ? `\n(and ${all.length - 50} more)` : "";
    return `[${all.length} contact cards]\n${all.slice(0, 50).map(contact).join("\n")}${more}`;
  }
  const place = message.locationMessage ?? message.liveLocationMessage;
  if (place) {
    const words = [one(place.name), one(place.address), one(place.caption)];
    return `[${message.locationMessage ? "Location" : "Live location"}] ${[
      ...words.filter(Boolean),
      `${Number(place.degreesLatitude)}, ${Number(place.degreesLongitude)}`,
    ].join(", ")}`;
  }
  const poll = Object.keys(message).find(
    (k) => /^pollCreationMessage(V\d+)?$/.test(k) && message[k],
  );
  if (poll) {
    // One version wraps the poll in a message of its own.
    if (message[poll].message) return describeOther(message[poll].message);
    const { name, options } = message[poll];
    const choices = (Array.isArray(options) ? options : [])
      .slice(0, 20)
      .map((o: any) => one(o?.optionName));
    return `[Poll] ${one(name, 500)}${choices.length ? ` (${choices.join(" / ")})` : ""}`;
  }
  const kind = Object.keys(message).find(
    (k) => !NOT_CONTENT.has(k) && message[k] != null && message[k] !== "",
  );
  if (!kind) return "";
  const words =
    NAMES[kind] ??
    kind
      .replace(/(Mess+age)?(V\d+)?$/, "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase();
  return `[A message of a kind this plugin cannot read: ${words}. Look at it on the phone.]`;
}
