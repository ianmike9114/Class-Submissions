// "Check all": count each learner's work (one learner per Claude run), build the
// review table, publish what the teacher approves, and undo it. Every score goes
// through grade-publish.mjs, which records it before it writes it.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { db, OWNER_EMAIL } from "../lms-agent/admin.mjs";
import { loadKey } from "../lms-agent/answer-key.mjs";
import { readPull } from "../lms-agent/copy-check.mjs";
import { feedbackProblem, ruleScore, secondLook } from "../lms-agent/grade-rules.mjs";
import { publishGrades } from "../lms-agent/grade-publish.mjs";
import { undoRun } from "../lms-agent/grade-undo.mjs";
import { matchesLine, readLines } from "../lms-agent/journal.mjs";
import { filterBySection, listPending } from "../lms-agent/pending.mjs";
import { fetchWork, pullSubs } from "../lms-agent/subs-pull.mjs";
import { touchStudentSubs } from "../lms-agent/touch.mjs";
import { runClaude } from "./claude.mjs";
import { CHECK_MS, hashOf, reviewRef } from "./jobs.mjs";
import { INSTRUCTS, LEARNER_SCHEMA, MIN_CONFIDENCE, SKIP, STRUCTURE_SCHEMA, applyReview, checkAnswer, checkStructure, learnerPrompt, scriptFeedback, structurePrompt } from "./check-rules.mjs";

export const MAX_LEARNERS = 300;
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2));
const folders = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []);
const emptied = (dir) => { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true }); return dir; };
const mine = (email) => String(email || "").trim().toLowerCase() === OWNER_EMAIL;

// What publishing must find unchanged on the laptop.
export function checkHashOf(kept) {
  return hashOf(Object.fromEntries(folders(kept).map((id) => [id, {
    grades: readJson(join(kept, id, "grades.json")), versions: readJson(join(kept, id, "flags.json")).versions,
  }])));
}

// Claude, one set of files at a time, in an emptied folder. A bad answer is
// tried once more; a limit or a time-out is not.
async function ask(run, { folder, files, prompt, schema, check }) {
  emptied(folder);
  for (const [name, from] of files) copyFileSync(from, join(folder, name));
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await run({ prompt, schema, cwd: folder, tools: "Read" });
    if (!reply.ok && reply.kind !== "bad") return { kind: reply.kind };
    const data = reply.ok ? check(reply.data) : null;
    if (data) return { data };
  }
  return { kind: "bad" };
}

export const checkAll = ({ checksDir, run = runClaude, fetchImpl = fetch } = {}) => async (job, { dir, at, progress = async () => {} }) => {
  const stampFile = join(dir, "check.json");
  if (!existsSync(stampFile)) writeJson(stampFile, { checkedAt: Date.now() });
  const { checkedAt } = readJson(stampFile);
  at("started");
  const timed = (url, options) => fetchImpl(url, { ...options, signal: AbortSignal.timeout(60000) });
  const pending = filterBySection(await listPending(), job.sectionId).filter((r) => r.sectionId === job.sectionId);
  const sectionName = String((await db.collection("sections").doc(job.sectionId).get()).data()?.sectionName || "");
  const total = pending.reduce((n, r) => n + r.pending, 0);
  const kept = emptied(join(checksDir, job.id));
  writeJson(join(kept, "check.json"), { checkedAt });
  mkdirSync(join(dir, "answers"), { recursive: true });
  mkdirSync(join(dir, "structure"), { recursive: true });

  const activities = [];
  const rows = [];
  let left = MAX_LEARNERS, finished = 0, fails = 0, stopped = "", seen = 0, more = false;
  // A limit stops every further run, and so do two failures in a row.
  const note = (kind) => {
    fails = kind === "failed" || kind === "timeout" ? fails + 1 : 0;
    if (kind === "limit" || fails >= 2) stopped = kind;
  };

  for (const activity of pending) {
    const id = activity.assignmentId;
    const lock = (reason) => rows.push({ id: `activity:${id}`, activityId: id, name: "", done: null, total: null, score: null, max: null, feedback: "", action: "skip", reason, note: "", locked: true });
    activities.push({ id, title: activity.title, totalPoints: activity.totalPoints });
    if (left <= 0) { more = true; lock("Not checked: run Check all again after publishing"); continue; }
    try {
      const made = (await db.collection("agentJobs").doc(id).get()).data();
      if (made && mine(made.ownerEmail) && made.preview?.hasKey) {
        let key = null;
        try { key = loadKey(id); } catch { /* unreadable counts as missing */ }
        if (!key) { lock(SKIP.noKey); continue; }
      }
      const pull = emptied(join(dir, "pull", id));
      const pulled = await pullSubs({ assignment: id, out: pull, fetchImpl: timed });
      at("pulled");
      const info = readJson(join(pull, "assignment.json"));
      const byHand = info.component === "performance" || info.allowedFileTypes === "video";
      let structure = info.answerKey?.parts || null;
      if (!structure && !byHand && !stopped) {
        const saved = join(dir, "structure", `${id}.json`);
        if (existsSync(saved)) structure = readJson(saved);
        else if (info.instructionsLink) {
          const work = await fetchWork(info.instructionsLink, timed);
          if (!work.error) {
            const file = join(dir, "structure", work.file);
            writeFileSync(file, work.data);
            const got = await ask(run, { folder: join(dir, "run"), files: [[work.file, file]], prompt: structurePrompt([work.file]), schema: STRUCTURE_SCHEMA, check: checkStructure });
            note(got.kind);
            if (got.data) { structure = got.data; writeJson(saved, structure); }
          }
        }
      }
      const info2 = readPull(pull, id);
      let key = null;
      try { key = loadKey(id); } catch { /* reported above */ }
      const grades = [];
      const mineRows = [];
      const ids = pulled.results.map((r) => r.submissionId);
      if (ids.length > left) more = true;
      for (const sid of ids.slice(0, left)) {
        left--;
        const folder = join(pull, sid);
        const meta = readJson(join(folder, "meta.json"));
        const files = [...meta.photos, meta.workFile, meta.hasCode && "code.txt"].filter(Boolean);
        const flagged = info2.flagged.has(sid);
        let skip = byHand ? SKIP.byHand : !meta.cap ? SKIP.noCap
          : !files.length ? (meta.fetchError ? SKIP.closed : SKIP.noFile)
          : !structure ? (stopped === "limit" ? SKIP.limit : stopped ? SKIP.unreachable : SKIP.noParts) : "";
        let answer = null, recount;
        if (!skip) {
          const saved = join(dir, "answers", `${sid}.json`);
          let cache = existsSync(saved) ? readJson(saved) : null;
          if (cache?.contentHash !== meta.contentHash) cache = { contentHash: meta.contentHash };
          const count = async (name) => {
            if (cache[name]) return cache[name];
            if (stopped) return null;
            const got = await ask(run, {
              folder: join(dir, "run"), files: files.map((f) => [f, join(folder, f)]),
              prompt: learnerPrompt(structure, files), schema: LEARNER_SCHEMA, check: (d) => checkAnswer(d, structure),
            });
            note(got.kind);
            if (!got.data) return null;
            cache[name] = got.data;
            writeJson(saved, cache);
            at("counted");
            return got.data;
          };
          answer = await count("first");
          if (!answer) skip = stopped === "limit" ? SKIP.limit : stopped ? SKIP.unreachable : SKIP.badAnswer;
          else {
            finished++;
            if (answer.problem === "none" && answer.done > 0) {
              const score = ruleScore(answer.done, answer.total, meta.cap);
              const why = secondLook({ action: "publish", done: answer.done, total: answer.total, score, confidence: answer.confidence },
                { cap: meta.cap, flagged, photos: info2.photos.get(sid), medianPhotos: info2.medianPhotos });
              if (why.length) {
                const second = await count("second");
                if (!second) skip = SKIP.recount;
                else {
                  recount = { done: second.done, total: second.total };
                  if (Math.abs(second.done - answer.done) > 1) skip = SKIP.recount;
                }
              }
            }
            skip = answer.problem !== "none" ? SKIP[answer.problem] : !answer.done ? SKIP.nothing
              : answer.confidence < MIN_CONFIDENCE ? SKIP.unsure : flagged ? SKIP.flagged : skip;
          }
        }
        const score = answer?.done ? ruleScore(answer.done, answer.total, meta.cap) : null;
        let feedback = "";
        if (score !== null) {
          const ok = answer.feedback && !feedbackProblem(answer.feedback, { studentName: meta.studentName, partial: score < meta.cap, parts: answer.parts, key });
          feedback = ok ? answer.feedback : scriptFeedback(answer.parts);
        }
        const action = skip ? "skip" : "publish";
        const shown = { action, score, feedback };
        const instructs = answer?.instructs ? INSTRUCTS : "";
        grades.push(skip
          ? { submissionId: sid, action, reason: skip, shown }
          : {
            submissionId: sid, action, done: answer.done, total: answer.total, parts: answer.parts, score, feedback,
            confidence: answer.confidence, ...(recount && { recount }), ...(instructs && { teacherNote: instructs }), shown,
          });
        mineRows.push({
          id: sid, activityId: id, name: meta.studentName, done: answer?.done ?? null, total: answer?.total ?? null,
          score, max: meta.cap, feedback, action, reason: skip, note: instructs, locked: false,
        });
        await progress(++seen, Math.min(total, MAX_LEARNERS));
      }
      const gradesFile = join(pull, "grades.json");
      writeJson(gradesFile, grades);
      const dry = await publishGrades({ assignment: id, gradesFile, dryRun: true, checkedAt });
      for (const e of dry.errors) {
        const reason = /changed/.test(e.reason) ? SKIP.changed : SKIP.refused;
        const i = grades.findIndex((g) => g.submissionId === e.submissionId);
        const row = mineRows.find((r) => r.id === e.submissionId);
        row.action = "skip";
        row.reason = reason;
        grades[i] = { submissionId: e.submissionId, action: "skip", reason, shown: { ...grades[i].shown, action: "skip" } };
      }
      writeJson(gradesFile, grades);
      // Kept for publishing: counts and versions, never a photo, a work file or an answer.
      const keep = join(kept, id);
      mkdirSync(keep, { recursive: true });
      for (const f of ["flags.json", "grades.json", "preview.json", "assignment.json"]) {
        if (existsSync(join(pull, f))) copyFileSync(join(pull, f), join(keep, f));
      }
      for (const g of grades) {
        mkdirSync(join(keep, g.submissionId), { recursive: true });
        copyFileSync(join(pull, g.submissionId, "meta.json"), join(keep, g.submissionId, "meta.json"));
      }
      rows.push(...mineRows.sort((a, b) => a.name.localeCompare(b.name)));
      at("kept");
    } catch (e) {
      if (e.crash) throw e;
      rmSync(join(kept, id), { recursive: true, force: true });
      lock(SKIP.failed);
    }
  }
  if (stopped && !finished) return { needs: stopped };
  const preview = {
    checkedAt, sectionName, activities: activities.length, learners: rows.filter((r) => !r.locked).length,
    toPublish: rows.filter((r) => r.action === "publish").length, more, checkHash: checkHashOf(kept),
  };
  return { preview, review: { ownerEmail: OWNER_EMAIL, sectionId: job.sectionId, checkedAt, rev: 1, activities, rows } };
};

// Which of the recorded scores are on the submissions now.
export async function publishedFrom(journal) {
  const byId = new Map();
  for (const l of readLines(journal)) byId.set(l.submissionId, [...(byId.get(l.submissionId) || []), l]);
  const out = [];
  for (const [id, lines] of byId) {
    const s = (await db.collection("submissions").doc(id).get()).data();
    const line = s && lines.find((l) => matchesLine(s, l));
    if (line) out.push({ id, line });
  }
  return out;
}

export const publishCheck = ({ checksDir, undoDir, clock = Date.now }) => async (job, { at, save }) => {
  const kept = join(checksDir, job.id);
  const journal = join(undoDir, `${job.id}.jsonl`);
  const review = (await reviewRef(job.id).get()).data();
  const have = !!review && existsSync(join(kept, "check.json"));
  if (!job.step && (!have || checkHashOf(kept) !== job.preview?.checkHash)) return { needs: "noCheck" };

  const changed = new Set();
  let failed = false;
  let skipped = 0, wanted = 0;
  if (have) {
    const runs = [];
    for (const assignment of folders(kept)) {
      // Written beside the checked grades, so those stay as the hash knows them.
      const gradesFile = join(kept, assignment, "publish.json");
      const { grades, ownerEdits } = applyReview(readJson(join(kept, assignment, "grades.json")), review.rows);
      writeJson(gradesFile, grades);
      skipped += grades.filter((g) => g.action === "skip").length;
      wanted += grades.filter((g) => g.action === "publish").length;
      runs.push({ assignment, gradesFile, ownerEdits, journal, checkedAt: job.preview.checkedAt });
    }
    const publish = async (opts) => {
      try {
        const r = await publishGrades(opts);
        for (const e of r.errors) if (/changed/.test(e.reason)) changed.add(e.submissionId);
      } catch (e) {
        if (e.crash) throw e;
        // A deleted activity has nothing to publish. Anything else is worth "Try again".
        if (!/^Assignment .* not found/.test(e.message)) failed = true;
      }
    };
    for (const r of runs) await publish({ ...r, dryRun: true });
    if (failed) return { needs: "sendError" };
    at("checked");
    await save("publishing"); // before the first score
    at("marked");
    for (const r of runs) {
      if (!(clock() - job.preview.checkedAt < CHECK_MS)) break; // no new score past 24 hours
      await publish({ ...r, at });
      at("published");
    }
  }
  const done = await publishedFrom(journal);
  let unmarked = false;
  for (const { line } of done) {
    try { await touchStudentSubs(line.studentUID, line.sectionId); } catch { unmarked = true; }
  }
  if (failed) return { needs: "sendError" }; // the table and the record stay, so a retry goes on
  if (unmarked) return { needs: "marker" };
  for (const { id } of done) changed.delete(id);
  return {
    result: { published: done.length, changed: changed.size, skipped, notPublished: Math.max(0, wanted - done.length - changed.size) },
    cleanup: () => rmSync(kept, { recursive: true, force: true }),
  };
};

export const undoPublish = ({ undoDir }) => async (job, { at }) => {
  const target = String(job.params?.jobId || "");
  if (!/^[A-Za-z0-9]{20}$/.test(target)) return { needs: "noUndo" };
  const check = (await db.collection("agentJobs").doc(target).get()).data();
  const journal = join(undoDir, `${target}.jsonl`);
  if (!check || !mine(check.ownerEmail) || check.type !== "checkAll" || check.state !== "done"
    || check.sectionId !== job.sectionId || !existsSync(journal)) return { needs: "noUndo" };
  const r = await undoRun({ audit: journal, at });
  at("undone");
  if (r.errors.length) return { needs: "undoPart" };
  return { undone: { restored: r.restored.length, already: r.already.length, changed: r.skipped.length }, target };
};
