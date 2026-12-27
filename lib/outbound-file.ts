// Opening a file that is about to be sent. The file is opened ONCE, everything
// that decides whether it may leave is asked of that open file, and the bytes
// come out of the same descriptor, so nothing can be put in its place between
// the check and the read.
//
// For a group tied to one session (lib/group-routes.ts) the file must also be
// in that group's folder. "In" is decided by identity, device and inode of
// each folder above it, not by comparing names: on a case-insensitive disk
// /Share and /share are one folder, and /share-old only starts with the same
// letters.
//
// Not covered, because it cannot be: a program running as this user that can
// write into the folder can also copy any file into it.

import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";

export type FolderRule = {
  /** The one folder the file may be in, at any depth. */
  folder: string;
  /** Folders it may not be in, even when they are inside that one. */
  never: string[];
  /** Nor anywhere under a folder that holds an entry of one of these names:
   *  another account's state directory, wherever it is kept. */
  neverBeside?: string[];
};

export type OpenFile = { fd: number; size: number };

const idOf = (s: BigIntStats): string => `${s.dev}:${s.ino}`;

function dirId(path: string): string | null {
  try {
    const s = statSync(path, { bigint: true });
    return s.isDirectory() ? idOf(s) : null;
  } catch {
    return null;
  }
}

/** Every folder above a path that has no links left in it. */
function foldersAbove(real: string): Set<string> {
  const ids = new Set<string>();
  for (let dir = dirname(real); ; dir = dirname(dir)) {
    // lstat: a link here means the path changed after it was resolved.
    const s = lstatSync(dir, { bigint: true });
    if (!s.isDirectory()) throw new Error("changed while it was checked");
    ids.add(idOf(s));
    if (dirname(dir) === dir) return ids;
  }
}

function assertInFolder(path: string, fd: number, rule: FolderRule): void {
  const opened = fstatSync(fd, { bigint: true });
  // Where the path leads NOW, after the open. Only if that is still the very
  // file that was opened do its parents say anything about it.
  const real = realpathSync(path);
  const there = lstatSync(real, { bigint: true });
  if (idOf(there) !== idOf(opened))
    throw new Error(`refusing to send ${path}: it changed while it was checked`);
  const above = foldersAbove(real);
  const folder = dirId(rule.folder);
  if (folder === null || !above.has(folder))
    throw new Error(
      `refusing to send ${path}: files for this group can only come from ${rule.folder}`,
    );
  for (const dir of rule.never) {
    const id = dirId(dir);
    if (id !== null && above.has(id))
      throw new Error(
        `refusing to send ${path}: files in ${dir} are never sent to this group`,
      );
  }
  if (rule.neverBeside)
    for (let dir = dirname(real); ; dir = dirname(dir)) {
      if (rule.neverBeside.some((name) => existsSync(join(dir, name))))
        throw new Error(
          `refusing to send ${path}: files in ${dir} are never sent to this group`,
        );
      if (dirname(dir) === dir) break;
    }
  // A second name for a file that lives elsewhere looks exactly like a file of
  // this folder. A copy is what the user can make instead, and means to.
  if (opened.nlink > 1n)
    throw new Error(
      `refusing to send ${path}: it is a hard link, so it may be a file from outside the folder; send a copy of it`,
    );
}

/** Opens a regular file for sending. The caller owns the descriptor: read it
 *  with readOpened or streamOpened (both close it), or close it. */
export function openForSending(
  path: string,
  rule: FolderRule | null,
  /** Test seam: runs between the open and the checks. */
  afterOpen: () => void = () => {},
): OpenFile {
  // NONBLOCK: opening a named pipe would otherwise wait for a writer, and
  // stop the whole server with it.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    afterOpen();
    const s = fstatSync(fd);
    if (!s.isFile()) throw new Error(`not a regular file: ${path}`);
    if (rule) assertInFolder(path, fd, rule);
    return { fd, size: s.size };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/** The file's bytes, at most the size it had when it was checked. */
export function readOpened({ fd, size }: OpenFile): Buffer {
  try {
    const bytes = Buffer.allocUnsafe(size);
    let at = 0;
    while (at < size) {
      const n = readSync(fd, bytes, at, size - at, at);
      if (n === 0) break; // truncated meanwhile
      at += n;
    }
    return bytes.subarray(0, at);
  } finally {
    closeSync(fd);
  }
}

/** The same bytes as a stream, for a file too large to hold in memory. It
 *  closes the descriptor when it ends or is destroyed. `size` is above 0. */
export function streamOpened({ fd, size }: OpenFile): Readable {
  return createReadStream("", { fd, start: 0, end: size - 1, autoClose: true });
}
