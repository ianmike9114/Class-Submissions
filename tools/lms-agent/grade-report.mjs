// Plain HTML report for the teacher, built from the pulled folder. Local files only.
//   node tools/lms-agent/grade-report.mjs --assignment <id> --grades <file>
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadKey, readableItems } from "./answer-key.mjs";
import { parseArgs, isMain } from "./cli.mjs";
import { FLAG_TEXT, pulledName, readPull } from "./copy-check.mjs";
import { checkEntry, clearedText, hasCleared, overrideOf, recountMissing, secondLook, sentences, skippedProblem, wrongText } from "./grade-rules.mjs";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const OUT = join("tools", "lms-agent", "out") + sep;
const KEY_NOTE = {
  saved: "Answers were checked against the module's saved answer key.",
  none: "No saved answer key for this assignment: the checker used its own reading of the answers and left out items it was not sure of. Please spot-check.",
};

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
const readJson = (file) => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const table = (head, rows) => rows.length
  ? `<table><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</table>`
  : "<p>None.</p>";

export function writeReport({ assignment, gradesFile }) {
  const file = resolve(gradesFile);
  const dir = dirname(file);
  const rel = relative(REPO, dir);
  if (!rel.startsWith("..") && !isAbsolute(rel) && !(rel + sep).startsWith(OUT)) {
    throw new Error("The report holds student names: inside the repo it may only go under tools/lms-agent/out/.");
  }
  const info = readJson(join(dir, "assignment.json"));
  if (info.id !== assignment) throw new Error(`That folder holds assignment ${info.id}, not ${assignment}.`);
  const pull = readPull(dir, assignment);
  const key = loadKey(assignment);

  const done = [], notPublished = [], second = [], overrides = [], notes = [];
  const entries = readJson(file);
  // Names instead of ids everywhere, including ids written inside a reason or note.
  const flagNames = new Map(pull.flags.flatMap((f) => f.submissionIds.map((id, i) => [id, f.studentNames?.[i]])));
  const nameOf = (id) => pulledName(dir, id) || flagNames.get(id) || id;
  const ids = [...new Set([...pull.photos.keys(), ...flagNames.keys(), ...entries.map((g) => String(g.submissionId || ""))])]
    .filter((id) => /^[\w-]+$/.test(id)).sort((a, b) => b.length - a.length);
  const anyId = ids.length ? new RegExp(`(?<![\\w-])(${ids.join("|")})(?![\\w-])`, "g") : null;
  const named = (text) => (anyId ? String(text ?? "").replace(anyId, nameOf) : String(text ?? ""));

  for (const g of entries) {
    const id = String(g.submissionId || "");
    const name = nameOf(id);
    let meta = null;
    if (pulledName(dir, id)) meta = readJson(join(dir, id, "meta.json"));
    const flagged = pull.flagged.has(id);
    const why = secondLook(g, { cap: meta?.cap, flagged, photos: pull.photos.get(id), medianPhotos: pull.medianPhotos });
    if (why.length) second.push([name, why.join("; ") + (recountMissing(g, why) ? " (recount missing)" : "")]);
    const override = overrideOf(g, { cap: meta?.cap, key });
    if (override) overrides.push([name, override.what, named(override.reason)]);
    if (g.teacherNote) notes.push([name, named(g.teacherNote)]);
    if (g.action === "skip" || g.skipReason) {
      let reason = named(g.reason || g.skipReason || "no reason given");
      if (flagged && hasCleared(g)) {
        const problem = skippedProblem(g, { cap: meta?.cap, flagged, key });
        reason = sentences(reason, problem ? `If cleared: not ready (${problem})` : clearedText(g, meta?.cap));
      }
      notPublished.push([name, reason]);
      continue;
    }
    if (!meta || !pull.photos.has(id)) { notPublished.push([name, "not in the last pull"]); continue; }
    const r = checkEntry(g, { cap: meta.cap, totalPoints: meta.totalPoints, studentName: meta.studentName, flagged, key });
    if (r.error || r.skip) { notPublished.push([name, r.error || r.skip]); continue; }
    done.push({ g, name, cap: meta.cap });
  }

  const rows = done.map(({ g, name, cap }) => [
    name,
    g.action === "return" ? "-" : g.basis === "rubric" ? "rubric" : `${g.done}/${g.total}`,
    g.action === "return" ? "returned" : `${g.score}/${cap}`,
    g.checked ? `${g.correct}/${g.checked}` : "-",
    g.feedback,
    [wrongText(g, key), named(g.misconception)].filter(Boolean).join(". ") || "-",
  ]);

  const checked = done.filter(({ g }) => g.checked);
  const misses = new Map();
  for (const { g } of checked) for (const item of new Set((g.wrongItems || []).map((w) => readableItems(key, [w.trim()])))) misses.set(item, (misses.get(item) || 0) + 1);
  const hard = [...misses].filter(([, n]) => n * 2 >= checked.length).sort((a, b) => b[1] - a[1]).map(([item, n]) => [item, `${n} of ${checked.length}`]);
  const help = checked.filter(({ g }) => g.correct * 5 < g.checked * 3).map(({ g, name }) => [name, `${g.correct} of ${g.checked} checked items correct`]);
  const flags = pull.flags.map((f) => [FLAG_TEXT[f.type] || f.type, f.submissionIds.map(nameOf).join(", ")]);

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Checking report: ${esc(info.title)}</title>
<style>
body{font-family:Arial,sans-serif;margin:24px;color:#111}header{text-align:center}header p{margin:2px}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #888;padding:4px 8px;text-align:left;vertical-align:top}
h2{font-size:1.1em;margin-top:24px}
@media print{body{margin:0;font-size:10pt}tr{break-inside:avoid}h2{break-after:avoid}}
</style></head><body>
<header><p><strong>Anonang National High School</strong></p><p>Anonang, San Fabian, Pangasinan</p></header>
<h1>${esc(info.title)}</h1>
<p>${KEY_NOTE[key ? "saved" : "none"]} Correct answers never change a score. This report is for the teacher only.</p>
<h2>Scores</h2>${table(["Student", "Done", "Score", "Correct", "Feedback the student will see", "Wrong items (private)"], rows)}
<h2>Notes for you</h2>${table(["Student", "Note"], notes)}
<h2>Overrides</h2>${table(["Student", "What was changed", "Reason"], overrides)}
<h2>Not published</h2>${table(["Student", "Reason"], notPublished)}
<h2>Flags (questions to check, not conclusions)</h2>${table(["What was noticed", "Submissions"], flags)}
<h2>Second look</h2>${table(["Student", "Why"], second)}
<h2>Items most students got wrong</h2>${table(["Item", "Missed by"], hard)}
<h2>Students who may need help</h2><p>A little extra practice or a short talk may help these students.</p>${table(["Student", "Result"], help)}
</body></html>
`;
  const out = join(dir, "report.html");
  writeFileSync(out, html);
  return out;
}

if (isMain(import.meta.url)) {
  const a = parseArgs();
  try {
    if (!a.assignment || !a.grades) throw new Error("--assignment and --grades are required.");
    console.log(`Report: ${writeReport({ assignment: a.assignment, gradesFile: a.grades })}`);
  } catch (e) { console.error(e.message); process.exit(1); }
}
