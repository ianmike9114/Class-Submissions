// The record that lets a publish be taken back. A line is written BEFORE its score. No Firebase.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

// Equal whatever the key order: Firestore does not keep it.
export function sameData(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameData(a[k], b[k]));
}

export function appendLine(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  // A crash can leave half a line: never glue the next one to it.
  const torn = existsSync(file) && /[^\n]$/.test(readFileSync(file, "utf8"));
  const fd = openSync(file, "a");
  try {
    writeSync(fd, `${torn ? "\n" : ""}${JSON.stringify(obj)}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

// An unreadable line is a half-written record. It is made before its score, so that score was never saved.
export function readLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((l) => {
    try { const x = JSON.parse(l); return x?.submissionId && x.new && x.previous ? [x] : []; }
    catch { return []; }
  });
}

// Does the submission still hold exactly what this line wrote?
export function matchesLine(s, line) {
  const at = line.action === "return" ? "returnedAt" : "publishedAt";
  return s.status === line.new.status && s[at] === line.new[at] && sameData(s.finalGrade, line.new.finalGrade);
}
