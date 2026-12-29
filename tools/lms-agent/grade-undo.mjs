// Revert a grade-publish run from its record, only where the doc still holds what the run wrote.
import { existsSync } from "node:fs";
import { db, assertOwned, FieldValue, parseArgs, isMain } from "./admin.mjs";
import { matchesLine, readLines, sameData } from "./journal.mjs";
import { touchStudentSubs } from "./touch.mjs";

// One entry per submission, however many times the run was retried.
export async function undoRun({ audit, dryRun = false, at = () => {} }) {
  if (!existsSync(audit)) throw new Error("No such audit file.");
  const groups = new Map();
  for (const l of readLines(audit)) groups.set(l.submissionId, [...(groups.get(l.submissionId) || []), l]);
  const summary = { restored: [], already: [], skipped: [], errors: [] };
  for (const [submissionId, lines] of groups) {
    const ref = db.collection("submissions").doc(submissionId);
    let handled = false;
    try {
      const out = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return { skip: "submission no longer exists" };
        const s = snap.data();
        assertOwned(s, `submission ${submissionId}`);
        const line = lines.find((l) => matchesLine(s, l));
        if (!line) {
          const before = lines.find((l) => s.status === l.previous.status && sameData(s.finalGrade ?? null, l.previous.finalGrade ?? null));
          return before ? { already: true, line: before } : { skip: "edited since the run (teacher or student changed it)" };
        }
        const when = line.action === "return" ? "returnedAt" : "publishedAt";
        if (!dryRun) {
          tx.update(ref, {
            finalGrade: line.previous.finalGrade ?? FieldValue.delete(),
            status: line.previous.status,
            [when]: line.previous[when] ?? FieldValue.delete(),
          });
        }
        return { line };
      });
      if (out.skip) { summary.skipped.push({ submissionId, reason: out.skip }); continue; }
      (out.already ? summary.already : summary.restored).push({ submissionId });
      if (dryRun) continue;
      handled = true;
      // Delete only the archive docs this run created (owner-checked first).
      for (const l of lines.filter((x) => x.action === "return" && x.attemptId)) {
        const attRef = db.collection("submissionAttempts").doc(l.attemptId);
        const att = await attRef.get();
        if (att.exists && att.data().submissionId === submissionId) { assertOwned(att.data(), `attempt ${l.attemptId}`); await attRef.delete(); }
      }
      await touchStudentSubs(out.line.studentUID, out.line.sectionId).catch((x) => summary.errors.push({ submissionId, reason: `marker: ${x.message}` }));
    } catch (x) { summary.errors.push({ submissionId, reason: x.message }); }
    if (handled) at("restored", submissionId); // outside the catch: a throw here stops the run like a crash
  }
  return summary;
}

if (isMain(import.meta.url)) {
  const a = parseArgs();
  try {
    if (!a.audit) throw new Error("--audit is required.");
    const r = await undoRun({ audit: a.audit, dryRun: !!a["dry-run"] });
    console.log(a["dry-run"] ? "DRY RUN - nothing written." : "Undo done.");
    console.log(`Summary: ${r.restored.length} restored, ${r.already.length} already as before, ${r.skipped.length} skipped, ${r.errors.length} errors.`);
    if (r.skipped.length) console.table(r.skipped);
    if (r.errors.length) console.table(r.errors);
  } catch (x) { console.error(x.message); process.exit(1); }
}
