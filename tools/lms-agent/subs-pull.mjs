// Pull the PENDING submissions of ONE assignment into a scratch folder for grading.
// Never reads the whole submissions collection (docs carry base64 photos).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerKeyPath, loadKey } from "./answer-key.mjs";
import { db, assertOwned, OWNER_EMAIL, parseArgs, isMain } from "./admin.mjs";
import { maxAfterReturns } from "./cap.mjs";
import { FLAG_TEXT, contentHash, findFlags, photoHash } from "./copy-check.mjs";

const MAX_BYTES = 10 * 1024 * 1024;

const safeId = (id) => {
  if (!/^[\w-]+$/.test(id)) throw new Error("That id cannot be used as a folder name.");
  return id;
};

export function driveId(url) {
  const m = String(url || "").match(/\/d\/([\w-]{10,})/) || String(url || "").match(/[?&]id=([\w-]{10,})/);
  return m ? m[1] : null;
}

// Returns { file, data } to write, or { error }. Plain, unauthenticated fetch only.
export async function fetchWork(link, fetchImpl = fetch) {
  const id = driveId(link);
  if (!id) return { error: "unsupported link (not a Google Docs/Drive link)" };
  const isDoc = /docs\.google\.com\/document\//.test(link);
  const url = isDoc
    ? `https://docs.google.com/document/d/${id}/export?format=txt`
    : `https://drive.google.com/uc?export=download&id=${id}`;
  let res;
  try { res = await fetchImpl(url, { redirect: "follow" }); }
  catch (e) { return { error: `fetch failed: ${e.message}` }; }
  if (!res.ok) return { error: `HTTP ${res.status} (file may be private)` };
  const type = (res.headers.get("content-type") || "").toLowerCase();
  if (type.includes("text/html")) return { error: "got an HTML page (private file or sign-in required)" };
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) return { error: "file too large to fetch" };
  if (type.startsWith("text/")) return { file: "work.txt", data: buf.toString("utf8") };
  if (type.includes("application/pdf")) return { file: "work.pdf", data: buf };
  return { error: `unsupported content type: ${type || "unknown"}` };
}

const EXT = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

export function decodeDataUrl(src) {
  const m = String(src || "").match(/^data:(image\/[\w.+-]+);base64,(.+)$/s);
  if (!m) return null;
  return { ext: EXT[m[1].toLowerCase()] || "img", buf: Buffer.from(m[2], "base64") };
}

const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const pagesOf = (s) => s.photoPages?.length ? s.photoPages : s.photoData ? [s.photoData] : [];
const copyItem = (submissionId, s, hashes, pulled) => ({ submissionId, studentUID: s.studentUID, studentName: s.studentName || "", hashes, pulled });

// Submissions of this assignment left in the folder by earlier pulls: compared without any read.
function earlierPulls(out, assignment) {
  const sameFolder = readJson(join(out, "assignment.json"))?.id === assignment;
  return readdirSync(out, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) => {
    const meta = readJson(join(out, e.name, "meta.json"));
    if (!meta || !(meta.assignmentId ? meta.assignmentId === assignment : sameFolder)) return [];
    const hashes = meta.photoHashes || (meta.photos || []).map((f) => join(out, e.name, f)).filter(existsSync).map((f) => photoHash(readFileSync(f)));
    return [copyItem(e.name, meta, hashes, false)];
  });
}

export async function pullSubs({ assignment, out, fetchImpl = fetch, compareGraded = false }) {
  if (!assignment || !out) throw new Error("--assignment and --out are required.");
  safeId(assignment);
  const aSnap = await db.collection("assignments").doc(assignment).get();
  if (!aSnap.exists) throw new Error(`Assignment ${assignment} not found.`);
  const a = assertOwned(aSnap.data(), `assignment ${assignment}`);
  if (a.type === "material") throw new Error("That is a material, not a gradable assignment.");
  if (a.allowedFileTypes === "quiz") throw new Error("Quizzes are auto-graded by the site; nothing to pull.");
  const key = loadKey(assignment);
  const answerKey = key ? { path: answerKeyPath(assignment), parts: key.parts.map(({ part, total }) => ({ part, total })) } : null;
  mkdirSync(out, { recursive: true });
  const items = new Map(earlierPulls(out, assignment).map((i) => [i.submissionId, i]));
  rmSync(join(out, "preview.json"), { force: true }); // a new pull needs a new dry run
  writeFileSync(join(out, "assignment.json"), JSON.stringify({
    id: assignment, title: a.title, instructions: a.instructions || "", instructionsLink: a.instructionsLink || "",
    rubricReferenceLink: a.rubricReferenceLink || "", totalPoints: a.totalPoints ?? null, component: a.component || null,
    allowedFileTypes: a.allowedFileTypes || null, sectionId: a.sectionId, answerKey,
  }, null, 2));

  const snap = await db.collection("submissions")
    .where("ownerEmail", "==", OWNER_EMAIL)
    .where("assignmentId", "==", assignment)
    .where("status", "==", "pending").get();

  let documentsRead = 1 + Math.max(snap.size, 1); // an empty query is billed as one read
  if (compareGraded) {
    const graded = await db.collection("submissions")
      .where("ownerEmail", "==", OWNER_EMAIL)
      .where("assignmentId", "==", assignment)
      .where("status", "in", ["published", "returned"]).get();
    documentsRead += Math.max(graded.size, 1);
    for (const d of graded.docs) {
      const s = assertOwned(d.data(), `submission ${d.id}`);
      const hashes = pagesOf(s).map(decodeDataUrl).filter(Boolean).map((p) => photoHash(p.buf));
      items.set(d.id, copyItem(d.id, s, hashes, false));
    }
  }

  const results = [];
  const metas = [];
  for (const d of snap.docs) {
    const s = assertOwned(d.data(), `submission ${d.id}`);
    const dir = join(out, safeId(d.id));
    mkdirSync(dir, { recursive: true });
    const photos = [];
    const hashes = [];
    pagesOf(s).forEach((src, i) => {
      const dec = decodeDataUrl(src);
      if (!dec) return;
      const name = `photo-${i + 1}.${dec.ext}`;
      writeFileSync(join(dir, name), dec.buf);
      photos.push(name);
      hashes.push(photoHash(dec.buf));
    });
    const meta = {
      submissionId: d.id, assignmentId: assignment, studentUID: s.studentUID, studentName: s.studentName || "", sectionId: a.sectionId,
      link: s.link || "", hasCode: !!s.code, returnCount: Number(s.returnCount) || 0,
      cap: maxAfterReturns(a.totalPoints, s.returnCount), totalPoints: a.totalPoints ?? null,
      submittedAt: s.submittedAt || null, contentHash: contentHash(s), photos, photoHashes: hashes,
    };
    if (s.code) writeFileSync(join(dir, "code.txt"), String(s.code));
    if (s.link) {
      const r = await fetchWork(s.link, fetchImpl);
      if (r.error) meta.fetchError = r.error;
      else { writeFileSync(join(dir, r.file), r.data); meta.workFile = r.file; }
    }
    items.set(d.id, copyItem(d.id, s, hashes, true));
    metas.push(meta);
    results.push({ submissionId: d.id, studentName: meta.studentName, photos: photos.length, workFile: meta.workFile || null, fetchError: meta.fetchError || null, cap: meta.cap });
  }

  const flags = findFlags([...items.values()]).map((f) => ({ ...f, studentNames: f.submissionIds.map((id) => items.get(id).studentName) }));
  for (const meta of metas) {
    meta.flags = flags.filter((f) => f.submissionIds.includes(meta.submissionId)).map((f) => ({ ...f, question: FLAG_TEXT[f.type] }));
    writeFileSync(join(out, meta.submissionId, "meta.json"), JSON.stringify(meta, null, 2));
  }
  writeFileSync(join(out, "flags.json"), JSON.stringify({
    assignmentId: assignment, documentsRead, comparedGraded: compareGraded,
    photos: Object.fromEntries(metas.map((m) => [m.submissionId, m.photos.length])),
    versions: Object.fromEntries(metas.map((m) => [m.submissionId, { submittedAt: m.submittedAt, returnCount: m.returnCount, contentHash: m.contentHash }])), flags,
  }, null, 2));
  return { count: results.length, results, flags, documentsRead, answerKey };
}

if (isMain(import.meta.url)) {
  const a = parseArgs();
  try {
    const r = await pullSubs({ assignment: a.assignment, out: a.out, compareGraded: !!a["compare-graded"] });
    console.log(`Pulled ${r.count} pending submission(s) to ${a.out}`);
    console.table(r.results);
    console.log(`Firestore documents read: ${r.documentsRead}`);
    console.log(r.answerKey ? `Answer key: ${r.answerKey.path}` : "Answer key: none saved for this assignment.");
    for (const f of r.flags) console.log(`Ask the teacher: ${FLAG_TEXT[f.type]} ${f.submissionIds.map((id, i) => `${f.studentNames[i]} (${id})`).join(", ")}`);
  } catch (e) { console.error(e.message); process.exit(1); }
}
