// The optional trigger word for the owner's "Message yourself" chat
// (WHATSAPP_SELF_CHAT_TRIGGER). Unset, everything the owner sends there goes
// to Claude. Set, only a message (or voice transcript) that starts with the
// word does; the rest are ordinary notes to self and are only logged.
//
// Pure functions, so the matching rules are tested here without a server.

// Spoken and typed openers that may come before the word: "Hey Nora", "Hi
// nora", "OK Nora". Whisper writes "Hey, Nora." for a spoken "hey nora", so
// the opener has to be allowed rather than the user having to avoid it.
const OPENERS = new Set(["hey", "hi", "hello", "ok", "okay", "yo"]);

// Words, case-folded: runs of letters and digits in any script. Everything
// else (punctuation, "#", "@", emoji, whitespace) only separates words, which
// is what makes "Nora," / "#nora" / "@Nora!" the same as "nora".
function words(text: string): string[] {
  return text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The configured trigger as words, or null when unset. An empty value, or
 *  one with no letters or digits in it ("#", " "), is unset: it could never
 *  match anything, and turning the self-chat off by accident is worse than
 *  ignoring a meaningless setting. */
export function parseSelfChatTrigger(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const trigger = words(raw);
  return trigger.length > 0 ? trigger : null;
}

/** Whether `text` starts with the trigger, as whole words. "Nora, check the
 *  build" and "hey nora check the build" match "nora"; "Noranda" and "ask
 *  nora" do not. One opener word ("hey") may come first, unless the trigger
 *  itself starts with it, in which case it must be spelled out in full. */
export function matchesSelfChatTrigger(
  text: string,
  trigger: readonly string[],
): boolean {
  const said = words(text);
  const startsAt = (offset: number) =>
    trigger.length > 0 && trigger.every((word, i) => said[offset + i] === word);
  if (startsAt(0)) return true;
  return OPENERS.has(said[0] ?? "") && !OPENERS.has(trigger[0]) && startsAt(1);
}
