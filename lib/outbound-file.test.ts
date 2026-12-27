import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openForSending, readOpened, streamOpened } from "./outbound-file";

// Ways to get a file out of the machine that is not in the group's folder.

function disk() {
  const root = mkdtempSync(join(tmpdir(), "wa-outbound-"));
  const share = join(root, "share");
  const state = join(root, "state");
  const inbox = join(state, "inbox");
  mkdirSync(join(share, "cuts"), { recursive: true });
  mkdirSync(join(root, "share-old"));
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(share, "ok.txt"), "fine");
  writeFileSync(join(share, "cuts", "deep.txt"), "deep");
  writeFileSync(join(root, "secret.txt"), "SECRET");
  writeFileSync(join(root, "share-old", "old.txt"), "OLD");
  writeFileSync(join(inbox, "photo.txt"), "PHOTO");
  const rule = { folder: share, never: [state] };
  const sent = (path: string, r = rule, afterOpen?: () => void) =>
    readOpened(openForSending(path, r, afterOpen)).toString();
  return { root, share, state, inbox, rule, sent };
}

describe("a file for a group with its own folder", () => {
  test("leaves from the folder, at any depth", () => {
    const { share, sent } = disk();
    expect(sent(join(share, "ok.txt"))).toBe("fine");
    expect(sent(join(share, "cuts", "deep.txt"))).toBe("deep");
    expect(sent(join(share, "cuts", "..", "ok.txt"))).toBe("fine");
  });

  test("does not leave from anywhere else", () => {
    const { root, share, inbox, sent } = disk();
    for (const path of [
      join(root, "secret.txt"),
      `${share}/../secret.txt`,
      `${share}/cuts/../../secret.txt`,
      // Starts with the same letters.
      join(root, "share-old", "old.txt"),
      join(inbox, "photo.txt"),
    ])
      expect(() => sent(path)).toThrow("can only come from");
  });

  test("a link out of the folder is refused, one that stays in it is not", () => {
    const { root, share, sent } = disk();
    symlinkSync(join(root, "secret.txt"), join(share, "link.txt"));
    symlinkSync(root, join(share, "up"));
    symlinkSync(join(share, "ok.txt"), join(share, "inside.txt"));
    expect(() => sent(join(share, "link.txt"))).toThrow("can only come from");
    expect(() => sent(join(share, "up", "secret.txt"))).toThrow(
      "can only come from",
    );
    expect(sent(join(share, "inside.txt"))).toBe("fine");
  });

  test("a hard link to a file from elsewhere is refused", () => {
    const { root, share, sent } = disk();
    linkSync(join(root, "secret.txt"), join(share, "hard.txt"));
    expect(() => sent(join(share, "hard.txt"))).toThrow("hard link");
  });

  test("the inbox stays shut even when the folder is above it", () => {
    const { root, state, inbox, sent } = disk();
    const wide = { folder: root, never: [state] };
    expect(sent(join(root, "secret.txt"), wide)).toBe("SECRET");
    expect(() => sent(join(inbox, "photo.txt"), wide)).toThrow("never sent");
    symlinkSync(join(inbox, "photo.txt"), join(root, "p.txt"));
    expect(() => sent(join(root, "p.txt"), wide)).toThrow("never sent");
  });

  test.each([".auth", ".token"])(
    "another account's inbox is shut too, wherever it is: %s",
    (mark) => {
      const { root, share, sent } = disk();
      const other = join(root, "other-account");
      mkdirSync(join(other, "inbox"), { recursive: true });
      writeFileSync(join(other, mark), "x");
      writeFileSync(join(other, "inbox", "p.txt"), "PHOTO");
      const wide = {
        folder: root,
        never: [],
        neverBeside: [".auth", ".token"],
      };
      expect(() => sent(join(other, "inbox", "p.txt"), wide)).toThrow(
        "never sent",
      );
      expect(sent(join(share, "ok.txt"), wide)).toBe("fine");
    },
  );

  // Only a disk that ignores case has two spellings of one folder.
  const root = mkdtempSync(join(tmpdir(), "wa-Case-"));
  const ignoresCase = existsSync(root.toUpperCase());
  test.if(ignoresCase)("another case of a name is the same place", () => {
    const { root, share, state, inbox, sent } = disk();
    expect(sent(join(share.toUpperCase(), "OK.TXT"))).toBe("fine");
    const shouting = { folder: root.toUpperCase(), never: [state] };
    expect(() =>
      sent(join(inbox.toUpperCase(), "PHOTO.TXT"), shouting),
    ).toThrow("never sent");
    expect(() =>
      sent(join(root, "SECRET.TXT"), { folder: share, never: [] }),
    ).toThrow("can only come from");
  });

  test("a folder that is not there, or is a file, lets nothing out", () => {
    const { root, share, sent } = disk();
    for (const folder of [join(root, "gone"), join(share, "ok.txt")])
      expect(() => sent(join(share, "ok.txt"), { folder, never: [] })).toThrow(
        "can only come from",
      );
  });
});

describe("a file swapped around the check", () => {
  test("before the check, by a link to one outside: refused", () => {
    const { root, share, sent } = disk();
    const path = join(share, "ok.txt");
    expect(() =>
      sent(path, undefined, () => {
        rmSync(path);
        symlinkSync(join(root, "secret.txt"), path);
      }),
    ).toThrow("refusing");
  });

  // Opened through a link that points out, then made innocent for the check.
  test("opened outside and swapped back in time: refused", () => {
    const { root, share, sent } = disk();
    const path = join(share, "x.txt");
    symlinkSync(join(root, "secret.txt"), path);
    expect(() =>
      sent(path, undefined, () => {
        rmSync(path);
        writeFileSync(path, "innocent");
      }),
    ).toThrow("changed while it was checked");
  });

  test("a parent folder swapped the same way: refused", () => {
    const { root, share, sent } = disk();
    mkdirSync(join(root, "evil"));
    writeFileSync(join(root, "evil", "f.txt"), "SECRET");
    mkdirSync(join(share, "real"));
    writeFileSync(join(share, "real", "f.txt"), "innocent");
    symlinkSync(join(root, "evil"), join(share, "d"));
    expect(() =>
      sent(join(share, "d", "f.txt"), undefined, () => {
        rmSync(join(share, "d"));
        renameSync(join(share, "real"), join(share, "d"));
      }),
    ).toThrow("changed while it was checked");
  });

  test("after the check: what was checked is what is read", async () => {
    const { root, share, rule } = disk();
    const path = join(share, "ok.txt");
    const swap = () => {
      rmSync(path);
      symlinkSync(join(root, "secret.txt"), path);
    };
    const whole = openForSending(path, rule);
    swap();
    expect(readOpened(whole).toString()).toBe("fine");
    rmSync(path);
    writeFileSync(path, "again");
    const streamed = openForSending(path, rule);
    swap();
    let text = "";
    for await (const part of streamOpened(streamed)) text += part;
    expect(text).toBe("again");
  });
});

describe("any file", () => {
  test("only the bytes that were there when it was checked are read", async () => {
    const { share } = disk();
    const path = join(share, "ok.txt");
    const one = openForSending(path, null);
    const two = openForSending(path, null);
    appendFileSync(path, " and more");
    expect(readOpened(one).toString()).toBe("fine");
    let text = "";
    for await (const part of streamOpened(two)) text += part;
    expect(text).toBe("fine");
  });

  test("a folder is not a file, and a named pipe does not hang the server", () => {
    const { share } = disk();
    expect(() => openForSending(share, null)).toThrow("not a regular file");
    if (process.platform === "win32") return;
    spawnSync("mkfifo", [join(share, "pipe")]);
    expect(() => openForSending(join(share, "pipe"), null)).toThrow(
      "not a regular file",
    );
  });

  test("the descriptor is closed however it ends", async () => {
    const { share } = disk();
    const path = join(share, "ok.txt");
    const open = (fd: number) => {
      try {
        return fstatSync(fd).isFile();
      } catch {
        return false;
      }
    };
    const read = openForSending(path, null);
    readOpened(read);
    expect(open(read.fd)).toBe(false);

    // A send that failed before the stream was read.
    const unread = openForSending(path, null);
    const stream = streamOpened(unread);
    stream.destroy();
    await new Promise((r) => setTimeout(r, 50));
    expect(open(unread.fd)).toBe(false);

    const kept = openForSending(path, null);
    expect(open(kept.fd)).toBe(true);
    closeSync(kept.fd);
    expect(readFileSync(path, "utf8")).toBe("fine");
  });
});
