import { describe, expect, test } from "bun:test";
import {
  matchesSelfChatTrigger,
  parseSelfChatTrigger,
} from "./self-chat-trigger";

describe("parseSelfChatTrigger", () => {
  test("unset, empty and word-less values are unset", () => {
    expect(parseSelfChatTrigger(undefined)).toBeNull();
    expect(parseSelfChatTrigger("")).toBeNull();
    expect(parseSelfChatTrigger("   ")).toBeNull();
    expect(parseSelfChatTrigger("#!")).toBeNull();
  });

  test("case and punctuation are folded away", () => {
    expect(parseSelfChatTrigger("Nora")).toEqual(["nora"]);
    expect(parseSelfChatTrigger(" #Nora, ")).toEqual(["nora"]);
    expect(parseSelfChatTrigger("Hey Claude")).toEqual(["hey", "claude"]);
  });
});

describe("matchesSelfChatTrigger", () => {
  const nora = parseSelfChatTrigger("nora")!;

  test.each([
    "nora check the build",
    "Nora, check the build",
    "NORA: check the build",
    "#nora check the build",
    "@Nora check the build",
    "  ...nora!",
    "Hey Nora, check the build",
    "hey, nora. check the build",
    "Hi nora",
    "OK Nora what's next",
    "nora",
    "Nora.",
    "Nora... check the build",
    "Nora - check the build",
    "Ｎｏｒａ, check the build",
    "No\u200bra check the build",
  ])("matches %p", (text) => {
    expect(matchesSelfChatTrigger(text, nora)).toBe(true);
  });

  test.each([
    "",
    "buy milk",
    "Noranda mining shares",
    "ask nora later",
    "hey there nora",
    "hey",
    "yes abcde",
    "/new",
    "Nora's birthday ideas",
    "nora.txt backup",
    "nora-adjacent thoughts",
  ])("does not match %p", (text) => {
    expect(matchesSelfChatTrigger(text, nora)).toBe(false);
  });

  test("a multi-word trigger must appear in full and in order", () => {
    const trigger = parseSelfChatTrigger("hey claude")!;
    expect(matchesSelfChatTrigger("Hey Claude, run it", trigger)).toBe(true);
    expect(matchesSelfChatTrigger("claude run it", trigger)).toBe(false);
    // The opener is part of this trigger, so it cannot also be skipped.
    expect(matchesSelfChatTrigger("hey hey claude", trigger)).toBe(false);
  });

  test("combining marks stay inside their word", () => {
    const hindi = parseSelfChatTrigger("नोरा")!;
    expect(hindi).toEqual(["नोरा"]);
    expect(matchesSelfChatTrigger("नोरा, फोन करो", hindi)).toBe(true);
    expect(matchesSelfChatTrigger("नीरा को फोन करो", hindi)).toBe(false);
    // "Zoë" typed decomposed (e + combining diaeresis) is the same word.
    const zoe = parseSelfChatTrigger("Zoë")!;
    expect(matchesSelfChatTrigger("Zoe\u0308, wake up", zoe)).toBe(true);
  });

  test("letters in other scripts are words too", () => {
    const trigger = parseSelfChatTrigger("Zoë")!;
    expect(matchesSelfChatTrigger("zoë, wake up", trigger)).toBe(true);
    expect(matchesSelfChatTrigger("zo wake up", trigger)).toBe(false);
  });
});
