// Weekly READ-ONLY backup of all teachers' class data to a local Google Drive folder.
//   node tools/lms-agent/backup.mjs [--dry-run]     (LMS_BACKUP_DIR overrides the folder)
//
// DELIBERATE EXCEPTION to the owner lock in admin.mjs: this script reads every teacher's
// documents and never calls the owner check. That is allowed ONLY because it is read-only.
// Never add a Firestore write here (a test fails if you do).
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { db } from "./admin.mjs";
import { parseArgs, isMain } from "./cli.mjs";

const DEFAULT_DIR = "G:\\My Drive\\LMS Backups\\";
const KEEP = 12;
const COLLECTIONS = ["teachers", "subjects", "sections", "assignments", "enrollments", "quizKeys", "classPrivate", "quizItems", "masterLists", "settings", "lessonPlans", "submissions"];
// Submissions carry base64 photos and pasted code, so only these fields are ever downloaded.
const SUBMISSION_FIELDS = ["assignmentId", "studentUID", "studentName", "ownerEmail", "status", "finalGrade", "returnCount", "submittedAt", "publishedAt", "quizSubmittedAt", "link"];
// Same labels as MANUAL_EXAMS in js/teacher.js (paper exams typed in by the teacher).
const EXAM_LABELS = { summative1: "Summative 1", summative2: "Summative 2", termExam: "Term Exam" };

const pad = (n) => String(n).padStart(2, "0");
const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Drops API-key-like fields at any depth. Class instances (Timestamps) pass through.
function stripKeys(v) {
  if (Array.isArray(v)) return v.map(stripKeys);
  if (v?.constructor !== Object) return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !/api[-_]?key/i.test(k)).map(([k, x]) => [k, stripKeys(x)]));
}

async function readAll() {
  const data = {};
  const counts = {};
  let reads = 0;
  for (const name of COLLECTIONS) {
    const col = db.collection(name);
    const snap = await (name === "submissions" ? col.select(...SUBMISSION_FIELDS) : col).get();
    data[name] = Object.fromEntries(snap.docs.map((d) => [d.id, stripKeys(d.data())]));
    counts[name] = snap.size;
    reads += Math.max(snap.size, 1); // an empty query is still billed one read
  }
  return { data, counts, reads };
}

function csvCell(value) {
  let s = String(value ?? "");
  // Student-typed text must not run as an Excel formula.
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function gradesCsv(data) {
  const rows = Object.values(data.submissions).map((s) => {
    const a = data.assignments[s.assignmentId] || {};
    const sec = data.sections[a.sectionId] || {};
    const subj = data.subjects[a.subjectId || sec.subjectId] || {};
    return [
      s.ownerEmail || a.ownerEmail, subj.name, sec.sectionName, a.title, s.studentName,
      s.finalGrade?.score, a.totalPoints, s.status,
      s.publishedAt ? day(new Date(s.publishedAt.toMillis?.() ?? s.publishedAt)) : "",
    ];
  });
  for (const e of Object.values(data.enrollments)) {
    const sec = data.sections[e.sectionId] || {};
    for (const [key, score] of Object.entries(e.manualScores || {})) {
      if (score == null) continue;
      rows.push([
        e.ownerEmail || sec.ownerEmail, data.subjects[sec.subjectId]?.name, sec.sectionName, EXAM_LABELS[key] || key,
        e.studentName, score, sec.manualExams?.[key], "exam", "",
      ]);
    }
  }
  const sortKey = (r) => r.slice(0, 5).join("\u0000");
  rows.sort((x, y) => sortKey(x).localeCompare(sortKey(y)));
  const header = ["Teacher email", "Subject", "Section", "Assignment", "Student name", "Score", "Total points", "Status", "Published date"];
  return "\uFEFF" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

// Writes every file to a .tmp first and renames only when all of them succeeded,
// so a failed run or same-day rerun never leaves a truncated backup.
function writeAll(dir, files) {
  const written = [];
  try {
    for (const [name, content] of Object.entries(files)) {
      const tmp = join(dir, `${name}.tmp`);
      writeFileSync(tmp, content, "utf8");
      written.push([tmp, join(dir, name)]);
    }
    for (const [tmp, file] of written) renameSync(tmp, file);
  } catch (err) {
    for (const [tmp] of written) rmSync(tmp, { force: true });
    throw err;
  }
}

// Removes dated folders beyond the newest KEEP. Anything not named YYYY-MM-DD is left alone.
function prune(dir) {
  const dated = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
    .map((e) => e.name)
    .sort();
  const old = dated.slice(0, -KEEP);
  for (const name of old) rmSync(join(dir, name), { recursive: true, force: true });
  return old;
}

export async function runBackup({ dir = process.env.LMS_BACKUP_DIR || DEFAULT_DIR, dryRun = false, now = new Date() } = {}) {
  const { data, counts, reads } = await readAll();
  const outPath = join(dir, day(now));
  if (dryRun) return { dryRun, counts, reads, outPath, pruned: [] };
  mkdirSync(outPath, { recursive: true });
  writeAll(outPath, { "grades.csv": gradesCsv(data), "data.json": JSON.stringify(data, null, 2) });
  return { dryRun, counts, reads, outPath, pruned: prune(dir) }; // prune only after a good write
}

if (isMain(import.meta.url)) {
  try {
    const r = await runBackup({ dryRun: !!parseArgs()["dry-run"] });
    for (const [name, n] of Object.entries(r.counts)) console.log(`${name}: ${n}`);
    console.log(`Reads used: ${r.reads}`);
    console.log(r.dryRun ? `Dry run: nothing written (would write to ${r.outPath})` : `Written to ${r.outPath}`);
    if (r.pruned.length) console.log(`Removed old backups: ${r.pruned.join(", ")}`);
  } catch (err) {
    console.error(`Backup failed: ${err.message}`);
    process.exitCode = 1;
  }
}
