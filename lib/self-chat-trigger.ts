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

// Characters that render as nothing and would split or hide a word.
const INVISIBLE = /[­​-‏⁠﻿]/g;

// A word is a run of letters (with their combining marks, so Indic and
// decomposed accents stay whole) and digits in any script. An apostrophe,
// dot or hyphen BETWEEN two such runs is part of the word, so "Nora's" and
// "nora.txt" are their own words and never read as "nora"; anywhere else
// (punctuation, "#", "@", emoji, whitespace) it only separates words, which
// is what makes "Nora," / "#nora" / "@Nora!" / "Nora." the same as "nora".
const WORD = /[\p{L}\p{M}\p{N}]+(?:['’.\-][\p{L}\p{M}\p{N}]+)*/gu;

// NFKC folds fullwidth letters and composes "Zoë" typed as two code points;
// toLowerCase (not toLocaleLowerCase) so the host's locale cannot change
// what matches.
function words(text: string): string[] {
  return (
    text.normalize("NFKC").replace(INVISIBLE, "").toLowerCase().match(WORD) ??
    []
  );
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
 *  build" and "hey nora check the build" match "nora"; "Noranda", "Nora's
 *  birthday" and "ask nora" do not. One opener word ("hey") may come first,
 *  unless the trigger itself starts with it, in which case it must be
 *  spelled out in full. */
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
