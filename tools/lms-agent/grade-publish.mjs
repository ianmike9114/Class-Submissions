// Publish grades the way js/teacher.js:5138-5154 does, with guardrails and an audit log.
// A real run needs a matching --dry-run (preview.json) from the last 24 hours.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadKey } from "./answer-key.mjs";
import { db, assertOwned, parseArgs, isMain } from "./admin.mjs";
import { maxAfterReturns } from "./cap.mjs";
import { readPull } from "./copy-check.mjs";
import { checkEntry, overrideOf, recountMissing, secondLook } from "./grade-rules.mjs";
import { touchStudentSubs } from "./touch.mjs";

const PREVIEW_MS = 24 * 60 * 60 * 1000;

function assertPreviewed(file, expected, now) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(file, "utf8")); }
  catch { throw new Error("No preview for these grades: do a dry run first (--dry-run) and show the teacher."); }
  if (receipt.hash !== expected.hash || receipt.assignmentId !== expected.assignmentId || receipt.minConfidence !== expected.minConfidence) {
    throw new Error("The grades or settings changed since the preview: run the dry run again.");
  }
  if (!(now >= receipt.time && now - receipt.time < PREVIEW_MS)) throw new Error("The preview is older than 24 hours: run the dry run again.");
}

export async function publishGrades({ assignment, gradesFile, minConfidence = 0.7, dryRun = false, now = Date.now() }) {
  const text = readFileSync(gradesFile, "utf8");
  const grades = JSON.parse(text.replace(/^\uFEFF/, "")); // PowerShell writes a BOM
  if (!Array.isArray(grades)) throw new Error("grades.json must be an array.");
  const dir = dirname(gradesFile);

  const aSnap = await db.collection("assignments").doc(assignment).get();
  if (!aSnap.exists) throw new Error(`Assignment ${assignment} not found.`);
  const a = assertOwned(aSnap.data(), `assignment ${assignment}`);
  if (a.type === "material" || a.allowedFileTypes === "quiz") throw new Error("Not a gradable (non-quiz) assignment.");

  const pull = readPull(dir, assignment);
  const key = loadKey(assignment);
  const previewFile = join(dir, "preview.json");
  const receipt = { assignmentId: assignment, hash: createHash("sha256").update(text).digest("hex"), minConfidence };
  if (!dryRun) assertPreviewed(previewFile, receipt, now);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const auditFile = join(dir, `audit-${stamp}.jsonl`);
  const summary = { published: [], returned: [], skipped: [], errors: [], secondLook: [], overrides: [], answerKey: !!key, auditFile: dryRun ? null : auditFile };
  const look = (g, cap) => secondLook(g, { cap, flagged: pull.flagged.has(g.submissionId), photos: pull.photos.get(g.submissionId), medianPhotos: pull.medianPhotos });
  const note = (g, cap) => {
    const why = look(g, cap);
    if (why.length) summary.secondLook.push({ submissionId: g.submissionId, why: why.join("; "), recount: g.recount === undefined ? "MISSING" : "recorded" });
    const override = overrideOf(g, { cap, key });
    if (override) summary.overrides.push({ submissionId: g.submissionId, ...override });
  };
  const changed = (s, seen) => !seen || JSON.stringify(seen.submittedAt) !== JSON.stringify(s.submittedAt || null) || seen.returnCount !== (Number(s.returnCount) || 0);

  for (const g of grades) {
    const id = g.submissionId;
    const skip = (reason) => summary.skipped.push({ submissionId: id, reason });
    const err = (reason) => summary.errors.push({ submissionId: id, reason });
    if (!id) { err("missing submissionId"); continue; }
    const action = g.action || (g.skipReason ? "skip" : "publish");
    if (action === "skip") { skip(`skip: ${g.reason || g.skipReason || "no reason given"}`); note({ ...g, action }); continue; }
    if (action !== "publish" && action !== "return") { err(`unknown action "${action}"`); continue; }
    if (!pull.photos.has(id)) { err("not in the last pull: run subs-pull again so it is counted and copy-checked"); continue; }

    const ref = db.collection("submissions").doc(id);
    try {
      const outcome = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return { error: "submission not found" };
        const s = snap.data();
        assertOwned(s, `submission ${id}`);
        if (s.assignmentId !== assignment) return { error: "submission belongs to a different assignment" };
        if (s.status !== "pending") return { skip: `status is ${s.status}, not pending` };
        const cap = maxAfterReturns(a.totalPoints, s.returnCount);
        // The grade was counted from the pulled photos: never apply it to anything newer.
        if (changed(s, pull.versions.get(id))) return { error: "changed since it was pulled, pull again", cap };
        const entry = { ...g, action };
        const check = checkEntry(entry, { cap, totalPoints: a.totalPoints, studentName: s.studentName, flagged: pull.flagged.has(id), minConfidence, key });
        if (check.error || check.skip) return { ...check, cap };
        const missing = !dryRun && recountMissing(entry, look(entry, cap));
        if (missing) return { error: missing, cap };
        // Only these fields are ever written: counts, correctness and notes stay local.
        const next = action === "publish"
          ? { finalGrade: { score: g.score, feedback: g.feedback.trim() }, status: "published", publishedAt: Date.now() }
          : { finalGrade: { feedback: g.feedback.trim() }, status: "returned", returnedAt: Date.now() };
        if (!dryRun) tx.update(ref, next);
        const at = action === "publish" ? "publishedAt" : "returnedAt";
        return { s, cap, next, prev: { finalGrade: s.finalGrade ?? null, status: s.status, [at]: s[at] ?? null } };
      });
      if (outcome.cap !== undefined) note({ ...g, action }, outcome.cap);
      if (outcome.error) { err(outcome.error); continue; }
      if (outcome.skip) { skip(outcome.skip); continue; }
      if (action === "return") {
        summary.returned.push({ submissionId: id, reason: g.reason || "", studentUID: outcome.s.studentUID });
        if (!dryRun) await recordReturn({ id, a, assignment, outcome, auditFile, err });
        continue;
      }
      const { studentUID } = outcome.s;
      summary.published.push({ submissionId: id, done: g.done, total: g.total, score: g.score, cap: outcome.cap, studentUID });
      if (!dryRun) {
        appendFileSync(auditFile, JSON.stringify({ ts: Date.now(), submissionId: id, assignmentId: assignment, sectionId: a.sectionId, studentUID, previous: outcome.prev, new: outcome.next }) + "\n");
        await touchStudentSubs(studentUID, a.sectionId).catch((e) => err(`published but marker failed: ${e.message}`));
      }
    } catch (e) { err(e.message); }
  }
  if (dryRun) writeFileSync(previewFile, JSON.stringify({ ...receipt, time: now }, null, 2));
  return summary;
}

// "Return for revision" like js/teacher.js:5167-5205, but WITHOUT returnCount: increment(1):
// the teacher decided agent returns (answers-only / incomplete worksheet) carry no -10 penalty.
// finalGrade has no score, so the student page shows the note but no "current grade" line.
async function recordReturn({ id, a, assignment, outcome, auditFile, err }) {
  const { s, prev, next } = outcome;
  let attemptId = null;
  try {
    const att = await db.collection("submissionAttempts").add({
      submissionId: id, assignmentId: s.assignmentId, studentUID: s.studentUID, studentName: s.studentName || "",
      ownerEmail: s.ownerEmail || a.ownerEmail, link: s.link || "", code: s.code || "", codeOutput: s.codeOutput || "",
      photoPages: s.photoPages || (s.photoData ? [s.photoData] : []),
      score: null, feedback: next.finalGrade.feedback,
      submittedAt: s.submittedAt || null, returnedAt: next.returnedAt,
    });
    attemptId = att.id;
  } catch (e) { err(`returned but attempt archive failed: ${e.message}`); }
  appendFileSync(auditFile, JSON.stringify({ ts: Date.now(), action: "return", submissionId: id, assignmentId: assignment, sectionId: a.sectionId, studentUID: s.studentUID, previous: prev, new: next, attemptId }) + "\n");
  await touchStudentSubs(s.studentUID, a.sectionId).catch((e) => err(`returned but marker failed: ${e.message}`));
}

if (isMain(import.meta.url)) {
  const a = parseArgs();
  try {
    if (!a.assignment || !a.grades) throw new Error("--assignment and --grades are required.");
    const dry = !!a["dry-run"];
    const r = await publishGrades({
      assignment: a.assignment, gradesFile: resolve(a.grades), dryRun: dry,
      minConfidence: a["min-confidence"] ? Number(a["min-confidence"]) : 0.7,
    });
    console.log(dry ? "DRY RUN - nothing written. Would publish:" : "Published:");
    console.table(r.published);
    if (r.returned.length) { console.log(dry ? "Would return (no penalty):" : "Returned (no penalty):"); console.table(r.returned); }
    if (r.skipped.length) { console.log("Skipped:"); console.table(r.skipped); }
    if (r.errors.length) { console.log("Errors:"); console.table(r.errors); }
    if (!r.answerKey) console.log("No saved answer key for this assignment: parts and wrong items are not checked against one.");
    if (r.overrides.length) { console.log("Overrides (show the teacher each one with its reason):"); console.table(r.overrides); }
    if (r.secondLook.length) { console.log("Second look (recount from the photos before showing the teacher):"); console.table(r.secondLook); }
    console.log(`Summary: ${r.published.length} ${dry ? "would publish" : "published"}, ${r.returned.length} ${dry ? "would return" : "returned"}, ${r.skipped.length} skipped, ${r.errors.length} errors.`);
    if (r.auditFile && (r.published.length || r.returned.length)) console.log(`Audit: ${r.auditFile}\nUndo: node tools/lms-agent/grade-undo.mjs --audit "${r.auditFile}"`);
  } catch (e) { console.error(e.message); process.exit(1); }
}
