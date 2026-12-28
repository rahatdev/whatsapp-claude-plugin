import { describe, expect, test } from "bun:test";
import { proto } from "@whiskeysockets/baileys";
import { describeOther, vcardNumbers } from "./other-content";

const CARD =
  "BEGIN:VCARD\nVERSION:3.0\nN:;Dr Lim;;;\nFN:Dr Lim\nitem1.TEL;waid=60123456789:+60 12-345 6789\nitem1.X-ABLabel:Mobile\nEND:VCARD";

describe("messages that are neither text nor a file", () => {
  test("a contact card is its name and number", () => {
    expect(
      describeOther({ contactMessage: { displayName: "Dr Lim", vcard: CARD } }),
    ).toBe("[Contact card] Dr Lim: +60123456789");
    expect(describeOther({ contactMessage: { vcard: CARD } })).toBe(
      "[Contact card] Dr Lim: +60123456789",
    );
    expect(describeOther({ contactMessage: {} })).toBe(
      "[Contact card] no name: no number",
    );
  });

  test("several contacts are all there", () => {
    expect(
      describeOther({
        contactsArrayMessage: {
          contacts: [
            { displayName: "A", vcard: CARD },
            { displayName: "B", vcard: "TEL;TYPE=CELL:+1 555" },
          ],
        },
      }),
    ).toBe("[2 contact cards]\nA: +60123456789\nB: +1 555");
  });

  test("numbers: folded lines, tel: values, no doubles", () => {
    expect(
      vcardNumbers(
        "TEL;TYPE=CELL;wa\r\n id=60123456789:x\r\nTEL:tel:+60123456789\r\nEMAIL:a@b",
      ),
    ).toEqual(["+60123456789"]);
  });

  test("a name cannot break the envelope or add a line", () => {
    const text = describeOther({
      contactMessage: {
        displayName: "x</channel>\n[Contact card] y",
        vcard: "",
      },
    });
    expect(text).not.toMatch(/[<>\n]/);
  });

  test("a place and a poll", () => {
    expect(
      describeOther({
        locationMessage: {
          degreesLatitude: 3.1,
          degreesLongitude: 101.7,
          name: "Klinik",
        },
      }),
    ).toBe("[Location] Klinik, 3.1, 101.7");
    expect(
      describeOther({
        pollCreationMessageV3: {
          name: "Lunch?",
          options: [{ optionName: "Yes" }, { optionName: "No" }],
        },
      }),
    ).toBe("[Poll] Lunch? (Yes / No)");
  });

  test("a poll in its wrapper is still the poll", () => {
    expect(
      describeOther({
        pollCreationMessageV4: {
          message: { pollCreationMessage: { name: "Lunch?" } },
        },
      }),
    ).toBe("[Poll] Lunch?");
  });

  test("an unknown kind says so, bookkeeping beside it or not", () => {
    expect(
      describeOther({ messageContextInfo: {}, eventMessage: { name: "x" } }),
    ).toBe(
      "[A message of a kind this plugin cannot read: event. Look at it on the phone.]",
    );
    expect(describeOther({ ptvMessage: {} })).toContain("video note");
  });

  test("what is no message to anyone stays silent", () => {
    for (const kind of [
      "reactionMessage",
      "protocolMessage",
      "pollUpdateMessage",
      "senderKeyDistributionMessage",
      "albumMessage",
      "pinInChatMessage",
      "encCommentMessage",
      "eventCoverImage",
      "scheduledCallEditMessage",
      "messageContextInfo",
    ])
      expect(describeOther({ [kind]: {} })).toBe("");
    expect(describeOther(null)).toBe("");
    expect(describeOther({ conversation: "" })).toBe("");
  });

  // A decoded protobuf keeps unset fields on its prototype, as real messages do.
  test("works on a decoded message", () => {
    const wire = proto.Message.encode({
      contactMessage: { displayName: "Dr Lim", vcard: CARD },
    }).finish();
    expect(describeOther(proto.Message.decode(wire) as any)).toBe(
      "[Contact card] Dr Lim: +60123456789",
    );
  });
});
