// READ-ONLY report to run before releasing a firestore.rules change:
//   node tools/lms-agent/precheck-rules.mjs
// Prints counts and document ids only, never names. Reads every teacher's
// documents (like backup.mjs) and must never write.
import { isMain } from "./cli.mjs";

const SUPER = "galutira.ianjoseph.f@gmail.com"; // owner of documents with no ownerEmail

export async function checkRules(db) {
  const read = async (name, ...fields) => {
    const col = db.collection(name);
    const snap = await (fields.length ? col.select(...fields) : col).get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  };
  const [sections, assignments, enrollments, submissions, joinCodes] = await Promise.all([
    read("sections", "ownerEmail"),
    read("assignments", "ownerEmail", "sectionId", "dueDate"),
    read("enrollments", "studentUID", "sectionId", "status"),
    read("submissions", "studentUID", "assignmentId", "status"), // docs carry photos: fields only
    read("joinCodes", "ownerEmail", "sectionId"),
  ]);
  const owner = (d) => d.ownerEmail || SUPER;
  const sectionOwner = new Map(sections.map((s) => [s.id, owner(s)]));
  const assignment = new Map(assignments.map((a) => [a.id, a]));
  const places = new Set(enrollments.filter((e) => e.status !== "pending").map((e) => `${e.sectionId}_${e.studentUID}`));
  const perStudent = new Map();
  for (const s of submissions) {
    if (!s.assignmentId) continue;
    const key = `${s.assignmentId}_${s.studentUID}`;
    perStudent.set(key, [...(perStudent.get(key) || []), s.id]);
  }
  const ids = (list) => list.map((d) => d.id);
  const foreign = (d) => sectionOwner.has(d.sectionId) && owner(d) !== SUPER && sectionOwner.get(d.sectionId) !== owner(d);

  return {
    // Handled by the new page; a page left open from before cannot submit.
    randomIdEnrollments: ids(enrollments.filter((e) => e.id !== `${e.sectionId}_${e.studentUID}`)),
    // Still editable. The student could also create one more at the normal id.
    randomIdSubmissions: ids(submissions.filter((s) => s.assignmentId && s.id !== `${s.assignmentId}_${s.studentUID}`)),
    doubleSubmissions: [...perStudent.values()].filter((v) => v.length > 1).map((v) => v.join(" + ")),
    // The student can no longer edit these.
    submissionsWithoutAssignment: ids(submissions.filter((s) => !assignment.has(s.assignmentId))),
    openWorkWithoutEnrollment: ids(submissions.filter((s) => s.status !== "published" && assignment.has(s.assignmentId)
      && !places.has(`${assignment.get(s.assignmentId).sectionId}_${s.studentUID}`))),
    // These never close.
    unreadableDueDates: ids(assignments.filter((a) => a.dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(a.dueDate))),
    assignmentsWithoutSection: ids(assignments.filter((a) => !a.sectionId)),
    // Should both be empty; anything here needs a look.
    assignmentsInAnotherOwnersSection: ids(assignments.filter(foreign)),
    joinCodesOfAnotherOwner: ids(joinCodes.filter(foreign)),
  };
}

if (isMain(import.meta.url)) {
  const { db } = await import("./admin.mjs");
  for (const [name, list] of Object.entries(await checkRules(db))) {
    console.log(`${name}: ${list.length}${list.length ? `  ${list.slice(0, 20).join(", ")}` : ""}`);
  }
}
