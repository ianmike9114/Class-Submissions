// Copy check: identical photo bytes within one assignment. No Firebase.
// A flag is a question for the teacher, never proof and never a penalty.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { median } from "./grade-rules.mjs";

export const FLAG_TEXT = {
  "same-photo-different-students": "The same photo appears in submissions from different students.",
  "student-submitted-twice": "One student has more than one submission for this assignment.",
  "photo-reused-in-submission": "The same photo appears more than once in one submission.",
};

// What was graded. submittedAt alone is not enough: a learner's edit may keep the old one.
export const contentHash = (s) => createHash("sha256")
  .update(JSON.stringify([s.link || "", s.demoLink || "", s.code || "", s.photoPages || [], s.photoData || ""])).digest("hex");

export const photoHash = (buf) => createHash("sha256").update(buf).digest("hex");

// items: [{ submissionId, studentUID, hashes, pulled }]. Only flags touching a pulled item are returned.
export function findFlags(items) {
  const byHash = new Map();
  const byStudent = new Map();
  const add = (map, key, item) => map.set(key, (map.get(key) || new Set()).add(item));
  const found = new Map();
  const flag = (type, group) => {
    const list = [...group];
    if (!list.some((i) => i.pulled)) return;
    const submissionIds = list.map((i) => i.submissionId).sort();
    found.set(`${type} ${submissionIds.join(" ")}`, { type, submissionIds });
  };
  for (const item of items) {
    if (item.studentUID) add(byStudent, item.studentUID, item);
    for (const h of item.hashes) add(byHash, h, item);
    if (new Set(item.hashes).size < item.hashes.length) flag("photo-reused-in-submission", [item]);
  }
  for (const group of byHash.values()) {
    if (new Set([...group].map((i) => i.studentUID)).size > 1) flag("same-photo-different-students", group);
  }
  for (const group of byStudent.values()) if (group.size > 1) flag("student-submitted-twice", group);
  return [...found.values()];
}

// The student's name from the pulled folder, or "" when that submission is not in it.
export function pulledName(dir, id) {
  if (!/^[\w-]+$/.test(id)) return "";
  try { return JSON.parse(readFileSync(join(dir, id, "meta.json"), "utf8")).studentName || ""; }
  catch { return ""; }
}

// flags.json as written by subs-pull, next to grades.json.
export function readPull(dir, assignment) {
  let data;
  try { data = JSON.parse(readFileSync(join(dir, "flags.json"), "utf8")); }
  catch { throw new Error(`No readable flags.json in ${dir}: run subs-pull with --out set to that folder.`); }
  if (data.assignmentId !== assignment) throw new Error(`That folder was pulled for assignment ${data.assignmentId}, not ${assignment}.`);
  return {
    flags: data.flags,
    versions: new Map(Object.entries(data.versions || {})),
    photos: new Map(Object.entries(data.photos)),
    medianPhotos: median(Object.values(data.photos)),
    flagged: new Set(data.flags.flatMap((f) => f.submissionIds)),
  };
}
