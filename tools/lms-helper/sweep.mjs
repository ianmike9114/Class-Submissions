// Nothing with names or scores stays behind: old review tables and check folders
// go. Run at start and hourly, only while no job is running. `undo/` is never touched.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { db, FieldValue, OWNER_EMAIL } from "../lms-agent/admin.mjs";
import { touchStudentSubs } from "../lms-agent/touch.mjs";
import { publishedFrom } from "./check-job.mjs";
import { REASONS, reviewRef } from "./jobs.mjs";

const OLD_MS = 48 * 3600000;
const UNDO_MS = 7 * 24 * 3600000;
const stamp = () => FieldValue.serverTimestamp();
const jobRef = (id) => db.collection("agentJobs").doc(id);

export async function sweep({ jobsDir, checksDir, undoDir, now = Date.now() }) {
  const reviews = await db.collection("agentReviews").where("ownerEmail", "==", OWNER_EMAIL).get();
  for (const doc of reviews.docs) {
    const id = doc.id;
    const job = (await jobRef(id).get()).data();
    if (!job || ["cancelled", "done"].includes(job.state)) { await doc.ref.delete(); continue; }
    if (now - doc.data().checkedAt <= OLD_MS) continue;
    const sent = job.step ? await publishedFrom(join(undoDir, `${id}.jsonl`)) : [];
    for (const { line } of sent) await touchStudentSubs(line.studentUID, line.sectionId); // a failure leaves it for the next sweep
    await db.runTransaction(async (tx) => {
      const j = (await tx.get(jobRef(id))).data();
      if (!j.step && ["ready", "needs", "approved"].includes(j.state)) { // nothing was published
        const gone = Object.fromEntries(["preview", "previewHash", "approvedHash", "approvedAt", "approvedReviewRev", "sendStartedAt"].map((k) => [k, FieldValue.delete()]));
        tx.delete(reviewRef(id));
        tx.update(jobRef(id), { ...gone, state: "needs", reason: REASONS.oldCheck, updatedAt: stamp() });
      } else if (j.step && ["needs", "approved"].includes(j.state)) {
        tx.delete(reviewRef(id));
        tx.update(jobRef(id), { state: "done", "result.published": sent.length, undoable: sent.length > 0, reason: FieldValue.delete(), updatedAt: stamp() });
      }
    });
  }
  const names = (dir) => (existsSync(dir) ? readdirSync(dir).filter((n) => /^[A-Za-z0-9]{20}$/.test(n)) : []);
  for (const [dir, keep] of [
    [jobsDir, (job) => ["working", "sending"].includes(job?.state)],
    [checksDir, (job) => !!job && !["done", "cancelled"].includes(job.state)],
  ]) {
    for (const id of names(dir)) {
      if (!keep((await jobRef(id).get()).data())) rmSync(join(dir, id), { recursive: true, force: true });
    }
  }
  const undoable = await db.collection("agentJobs").where("ownerEmail", "==", OWNER_EMAIL).where("undoable", "==", true).get();
  for (const doc of undoable.docs) {
    if (now - (doc.data().updatedAt?.toMillis?.() ?? now) > UNDO_MS) await doc.ref.update({ undoable: false });
  }
}
