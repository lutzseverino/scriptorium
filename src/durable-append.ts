import {
  closeSync,
  fsyncSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

// Sync the replacement and its directory before publishing any dependent
// change. Used for both the write-ahead record and the policy it protects.
export function durableReplace(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  const partial = `${path}.partial`;
  const file = openSync(partial, "w", 0o600);
  try {
    writeFileSync(file, text);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(partial, path);
  const directory = openSync(dirname(path), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

// Complete only the missing suffix of an append whose intent was saved.
export function durableAppend(log: string, offset: number, text: string) {
  mkdirSync(dirname(log), { recursive: true });
  const file = openSync(log, "a+", 0o600);
  try {
    const bytes = Buffer.from(text);
    const written = fstatSync(file).size - offset;
    if (written < 0 || written > bytes.length)
      throw new Error("the journal length disagrees with its pending append");
    const prefix = Buffer.alloc(written);
    if (
      readSync(file, prefix, 0, written, offset) !== written ||
      !prefix.equals(bytes.subarray(0, written))
    )
      throw new Error("the journal disagrees with its pending append");
    // A short append, even inside a JSON line or UTF-8 character, resumes
    // at the exact byte. Committed bytes are never rewritten or truncated.
    for (let at = written; at < bytes.length;) {
      const count = writeSync(file, bytes, at, bytes.length - at);
      if (count === 0) throw new Error("the journal append made no progress");
      at += count;
    }
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}
