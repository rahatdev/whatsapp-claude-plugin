// The permission questions that are open right now, on the server that holds
// the WhatsApp connection: which session asked, which cards carry the
// question, and what became of the ones that are over.
//
// A question belongs to ONE session (its origin) and an answer goes back there
// and nowhere else. Two sessions can come up with the same five letters; they
// stay two questions here.
//
// Bookkeeping only. server.ts sends, checks who answers, and delivers.

import type { Question } from "./permission-card";

/** A WhatsApp message that carries a question. */
export type Card = { id: string; chat: string };

export type Open<Origin> = {
  q: Question;
  origin: Origin;
  /** The asking session's name, as WHATSAPP_SELF_CHAT_SESSION would have it. */
  name: string;
  /** Who the call would write to, once looked up. */
  to?: string;
  cards: (Card & { at: number })[];
  /** When the owner was last reminded of it. */
  remindedAt: number;
  sending: boolean;
  /** The owner's answer, on its way to the session. The question is over once
   *  that session has it, not before. */
  answer?: "allow" | "deny";
  /** The last reason it could not be sent, so the log says each one once. */
  trouble?: string;
};

/** A question that is over, and how. */
export type Closed<Origin> = Open<Origin> & { how: string };

const CLOSED_KEPT = 200;

export class PermissionDesk<Origin> {
  private open: Open<Origin>[] = [];
  private closed: Closed<Origin>[] = [];

  /** Puts a question on the desk. Asked again by the same session it is the
   *  same question, on a new connection too: it then names a card it already
   *  has, or puts the very same question while the old connection is `gone`. */
  add(
    origin: Origin,
    name: string,
    q: Question,
    cards: (Card & { at: number })[] = [],
    gone: (origin: Origin) => boolean = () => false,
  ): Open<Origin> {
    const known = this.open.find(
      (e) =>
        e.q.id === q.id &&
        (e.origin === origin ||
          e.cards.some((c) => cards.some((d) => d.id === c.id)) ||
          (gone(e.origin) &&
            e.name === name &&
            e.q.session === q.session &&
            e.q.tool === q.tool &&
            e.q.preview === q.preview)),
    );
    if (known) {
      known.origin = origin;
      return known;
    }
    const entry: Open<Origin> = {
      q,
      origin,
      name,
      cards: [...cards],
      remindedAt: 0,
      sending: false,
    };
    this.open.push(entry);
    return entry;
  }

  all(): readonly Open<Origin>[] {
    return this.open;
  }
  isOpen(entry: Open<Origin>): boolean {
    return this.open.includes(entry);
  }
  byId(id: string): Open<Origin>[] {
    return this.open.filter((e) => e.q.id === id);
  }
  byCard(messageId: string): Open<Origin> | undefined {
    return this.open.find((e) => e.cards.some((c) => c.id === messageId));
  }
  from(origin: Origin, id: string): Open<Origin> | undefined {
    return this.open.find((e) => e.origin === origin && e.q.id === id);
  }

  /** The question is over. Remembered for a while, so a late answer can be
   *  told so instead of going nowhere. */
  close(entry: Open<Origin>, how: string): void {
    this.open = this.open.filter((e) => e !== entry);
    // `cards` is shared: one still on its way is added to it later.
    this.closed.push({ ...entry, how });
    if (this.closed.length > CLOSED_KEPT) this.closed.shift();
  }

  closedById(id: string): Closed<Origin> | undefined {
    return this.closed.findLast((c) => c.q.id === id);
  }
  closedFrom(origin: Origin, id: string): Closed<Origin> | undefined {
    return this.closed.findLast((c) => c.origin === origin && c.q.id === id);
  }
  closedByCard(messageId: string): Closed<Origin> | undefined {
    return this.closed.find((c) => c.cards.some((d) => d.id === messageId));
  }

  /** Whether a message carries a question, open or over: no session may react
   *  to it or edit it. */
  isCard(messageId: string): boolean {
    return !!this.byCard(messageId) || !!this.closedByCard(messageId);
  }
}

/** What a reaction says: skin tones and the emoji selector change nothing. */
export function reactionAnswer(emoji: string): "allow" | "deny" | null {
  const plain = emoji.replace(/[\u{1f3fb}-\u{1f3ff}\ufe0f]/gu, "");
  if (["👍", "✅", "👌", "🆗"].includes(plain)) return "allow";
  if (["👎", "❌", "🚫", "✋"].includes(plain)) return "deny";
  return null;
}
