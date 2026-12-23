// Moves class lists, join codes and quiz questions into the owner-only records
// (see js/private-data.js), for ALL teachers.
//   node tools/lms-agent/move-private-data.mjs                              dry run, writes nothing
//   node tools/lms-agent/move-private-data.mjs --apply --backup-dir <dir>   dir outside the repo
//   node tools/lms-agent/move-private-data.mjs --undo <backup file>
// --apply and --undo also need --live when FIRESTORE_EMULATOR_HOST is not set.
// Prints counts and document ids only, never names or questions. Safe to run
// again, also after being interrupted: every class or quiz is one transaction.
//
// DELIBERATE EXCEPTION to the owner lock in admin.mjs: the move covers every
// teacher's documents.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { attemptRunning, publicAssignment, rosterEntries, rosterNames } from "../../js/private-data.js";
import { parseArgs, isMain } from "./cli.mjs";

const SUPER = "galutira.ianjoseph.f@gmail.com"; // owner of documents with no ownerEmail
const KIND = "move-private-data";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const owner = (d) => d.ownerEmail || SUPER;
const has = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
// Key order does not matter in a Firestore map.
const canon = (v) => JSON.stringify(v, (_, x) => x && x.constructor === Object
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
const same = (a, b) => canon(a) === canon(b);
const sameRoster = (a, b) => same(rosterEntries(a), rosterEntries(b));
const oldSectionFields = (s) => has(s, "roster") || has(s, "joinCode");
const oldQuizFields = (a) => has(a?.quiz, "questions");

// ---------- guards ----------
function assertMayWrite(live) {
  if (!process.env.FIRESTORE_EMULATOR_HOST && !live) {
    throw new Error("This is not the emulator. Add --live only if you mean to change the real project.");
  }
}

function realPath(p) {
  let head = resolve(p);
  const tail = [];
  while (!existsSync(head) && dirname(head) !== head) {
    tail.unshift(head.slice(dirname(head).length).replace(/^[\\/]/, ""));
    head = dirname(head);
  }
  return join(realpathSync.native(head), ...tail);
}

function outsideRepo(dir) {
  const rel = relative(realPath(REPO), realPath(dir));
  if (!rel.startsWith("..") && !isAbsolute(rel)) {
    throw new Error("The backup folder must be outside the repository (it holds names and quiz questions).");
  }
  return resolve(dir);
}

const database = async () => (await import("./admin.mjs")).db;

// ---------- reading ----------
async function readState(db) {
  const all = async (name) => new Map((await db.collection(name).get()).docs.map((d) => [d.id, d.data()]));
  const [sections, assignments, joinCodes, classPrivate, quizItems] = await Promise.all(
    ["sections", "assignments", "joinCodes", "classPrivate", "quizItems"].map(all));
  return { sections, assignments, joinCodes, classPrivate, quizItems };
}

async function runningQuizzes(db, assignments, now) {
  const [attempts, subs] = await Promise.all([
    db.collection("quizAttempts").get(),
    db.collection("submissions").select("assignmentId", "studentUID").get(), // docs carry photos
  ]);
  const handedIn = new Set(subs.docs.map((d) => `${d.data().assignmentId}_${d.data().studentUID}`));
  const running = new Set();
  for (const d of attempts.docs) {
    const t = d.data();
    const a = assignments.get(t.assignmentId);
    if (a?.quiz && !handedIn.has(`${t.assignmentId}_${t.studentUID}`)
      && attemptRunning(t.startedAt?.toMillis?.() ?? 0, a.quiz, now)) running.add(t.assignmentId);
  }
  return running;
}

// ---------- what to do with one class / one quiz ----------
// null = nothing to move; { skip } = leave it and report; otherwise the writes.
function planSection(id, section, priv, pointer) {
  if (!section || !oldSectionFields(section)) return null;
  const own = owner(section);
  const code = priv?.joinCode || section.joinCode || "";
  if (priv && priv.ownerEmail !== own) return { skip: "private record has another owner" };
  if (pointer && pointer.sectionId !== id) return { skip: "join code points to another section" };
  if (pointer && pointer.ownerEmail !== own) return { skip: "join code record has another owner" };
  const next = priv ?? { ownerEmail: own, joinCode: code, roster: section.roster || [] };
  const differs = !!priv && ((has(section, "roster") && !sameRoster(section.roster, priv.roster))
    || (has(section, "joinCode") && section.joinCode !== priv.joinCode));
  return {
    create: priv ? null : next,
    code,
    newPointer: code && !pointer ? { sectionId: id, ownerEmail: own } : null, // codes from before joinCodes existed
    names: rosterNames(next.roster),
    expected: next,
    note: differs ? "newer private record kept" : code && !pointer ? "join code record created" : "",
  };
}

function planAssignment(id, a, items) {
  if (!a) return null;
  if (!oldQuizFields(a)) {
    return a.allowedFileTypes === "quiz" && a.type !== "material" && !items ? { skip: "quiz with no questions" } : null;
  }
  const questions = a.quiz.questions;
  if (!items && !questions?.length) return { skip: "quiz with no questions" };
  if (items && items.ownerEmail !== owner(a)) return { skip: "private record has another owner" };
  const next = items ?? { ownerEmail: owner(a), questions };
  return {
    create: items ? null : next,
    quiz: { ...publicAssignment(a).quiz, questionCount: next.questions.length },
    expected: next,
    note: items && !same(items.questions, questions) ? "newer private record kept" : "",
  };
}

const marker = (assignmentId) => {
  const now = Date.now();
  return { assignmentsVersion: now, [`assignmentVersions.${assignmentId}`]: now };
};

// ---------- backup ----------
const encode = (v) => {
  if (v instanceof Timestamp) return { __timestamp: [v.seconds, v.nanoseconds] };
  if (Array.isArray(v)) return v.map(encode);
  return v && v.constructor === Object ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x)])) : v;
};
const decode = (v) => {
  if (Array.isArray(v)) return v.map(decode);
  if (!v || v.constructor !== Object) return v;
  if (v.__timestamp) return new Timestamp(...v.__timestamp);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x)]));
};

function writeBackup(dir, state, sectionIds, assignmentIds) {
  const docs = {};
  const keep = (col, id) => { docs[`${col}/${id}`] = encode(state[col].get(id) ?? null); };
  for (const id of sectionIds) {
    keep("sections", id);
    keep("classPrivate", id);
    const code = state.classPrivate.get(id)?.joinCode || state.sections.get(id).joinCode;
    if (code) keep("joinCodes", code);
  }
  for (const id of assignmentIds) {
    keep("assignments", id);
    keep("quizItems", id);
    const sectionId = state.assignments.get(id).sectionId;
    if (sectionId) keep("sections", sectionId);
  }
  mkdirSync(dir, { recursive: true });
  const createdAt = new Date().toISOString();
  const file = join(dir, `${KIND}-${createdAt.replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify({ kind: KIND, createdAt, docs }), { encoding: "utf8", flag: "wx" });
  if (!same(JSON.parse(readFileSync(file, "utf8")).docs, docs)) {
    throw new Error("The backup file does not match what was read. Nothing was changed.");
  }
  return file;
}

// ---------- move ----------
export async function runMove({ apply = false, backupDir, live = false, now = Date.now(), onWritten } = {}) {
  if (apply) {
    assertMayWrite(live);
    if (!backupDir) throw new Error("--apply needs --backup-dir <folder outside the repository>.");
    backupDir = outsideRepo(backupDir);
  }
  const db = await database();
  const state = await readState(db);
  const running = await runningQuizzes(db, state.assignments, now);

  const report = { apply, sections: { move: [], skip: [] }, assignments: { move: [], skip: [] }, notes: [], mismatches: [] };
  const sort = (kind, id, plan) => {
    if (!plan) return;
    if (plan.skip) report[kind].skip.push({ id, reason: plan.skip });
    else {
      report[kind].move.push(id);
      if (plan.note) report.notes.push({ id, note: plan.note });
    }
  };
  for (const [id, s] of [...state.sections].sort()) {
    const priv = state.classPrivate.get(id);
    sort("sections", id, planSection(id, s, priv, state.joinCodes.get(priv?.joinCode || s.joinCode)));
  }
  for (const [id, a] of [...state.assignments].sort()) {
    const plan = planAssignment(id, a, state.quizItems.get(id));
    sort("assignments", id, plan && !plan.skip && running.has(id) ? { skip: "attempts running now" } : plan);
  }
  report.stillOnOpenRecords = [
    ...report.sections.skip.filter((x) => oldSectionFields(state.sections.get(x.id))).map((x) => `sections/${x.id}`),
    ...report.assignments.skip.filter((x) => state.assignments.get(x.id).quiz?.questions?.length).map((x) => `assignments/${x.id}`),
  ];
  if (!apply || (!report.sections.move.length && !report.assignments.move.length)) return report;

  report.backupFile = writeBackup(backupDir, state, report.sections.move, report.assignments.move);
  const ref = (col, id) => db.collection(col).doc(id);
  const read = async (tx, col, id) => (await tx.get(ref(col, id))).data();
  const written = new Map(); // "col/id" -> what the check below expects

  for (const id of report.sections.move) {
    const plan = await db.runTransaction(async (tx) => {
      const section = await read(tx, "sections", id);
      const priv = await read(tx, "classPrivate", id);
      const code = priv?.joinCode || section?.joinCode;
      const fresh = planSection(id, section, priv, code ? await read(tx, "joinCodes", code) : undefined);
      if (!fresh || fresh.skip) return fresh;
      if (fresh.create) tx.create(ref("classPrivate", id), fresh.create);
      if (fresh.newPointer) tx.create(ref("joinCodes", fresh.code), { ...fresh.newPointer, names: fresh.names });
      else if (fresh.code) tx.update(ref("joinCodes", fresh.code), { names: fresh.names });
      tx.update(ref("sections", id), { roster: FieldValue.delete(), joinCode: FieldValue.delete() });
      return fresh;
    });
    if (plan?.skip) report.mismatches.push({ id, problem: `changed during the run: ${plan.skip}` });
    else if (plan) written.set(`sections/${id}`, plan);
    onWritten?.(id);
  }
  for (const id of report.assignments.move) {
    const plan = await db.runTransaction(async (tx) => {
      const a = await read(tx, "assignments", id);
      const fresh = planAssignment(id, a, await read(tx, "quizItems", id));
      if (!fresh || fresh.skip) return fresh;
      const section = a.sectionId ? await read(tx, "sections", a.sectionId) : undefined;
      if (fresh.create) tx.create(ref("quizItems", id), fresh.create);
      tx.update(ref("assignments", id), { quiz: fresh.quiz });
      if (section) tx.update(ref("sections", a.sectionId), marker(id)); // students refetch
      return fresh;
    });
    if (plan?.skip) report.mismatches.push({ id, problem: `changed during the run: ${plan.skip}` });
    else if (plan) written.set(`assignments/${id}`, plan);
    onWritten?.(id);
  }

  // Check every document against what should be there now.
  const after = await readState(db);
  const bad = (id, problem) => report.mismatches.push({ id, problem });
  for (const [path, plan] of written) {
    const [col, id] = path.split("/");
    if (col === "sections") {
      if (oldSectionFields(after.sections.get(id))) bad(id, "old fields still on the section");
      if (!same(after.classPrivate.get(id), plan.expected)) bad(id, "private record differs");
      if (plan.code && !same(after.joinCodes.get(plan.code)?.names, plan.names)) bad(id, "picker names differ");
    } else {
      if (oldQuizFields(after.assignments.get(id))) bad(id, "questions still on the assignment");
      if (!same(after.quizItems.get(id), plan.expected)) bad(id, "private record differs");
    }
  }
  return report;
}

// ---------- undo ----------
// Puts the class lists, codes and questions back on the sections and
// assignments, so the previous page and rules work again. The private records
// are the source (they hold anything changed or created since the move), the
// backup only supplies the original shape and anything a private record lacks.
export async function runUndo({ file, live = false, onWritten } = {}) {
  assertMayWrite(live);
  const backup = JSON.parse(readFileSync(file, "utf8"));
  if (backup.kind !== KIND) throw new Error("That is not a backup made by this script.");
  const docs = new Map(Object.entries(backup.docs).map(([k, v]) => [k, decode(v)]));
  const db = await database();
  const state = await readState(db);
  const ref = (col, id) => db.collection(col).doc(id);
  const read = async (tx, col, id) => (await tx.get(ref(col, id))).data();

  const report = { sections: [], assignments: [], conflicts: [], notes: [] };
  const ids = (kept, col, field) => [...new Set([
    ...state[kept].keys(),
    ...[...docs].filter(([k, v]) => k.startsWith(`${col}/`) && v && field(v)).map(([k]) => k.split("/")[1]),
  ])].sort();
  const settle = (kind, id, result) => {
    if (result?.conflict) report.conflicts.push({ id, problem: result.conflict });
    else if (result) {
      report[kind].push(id);
      if (result.note) report.notes.push({ id, note: result.note });
    }
  };

  for (const id of ids("classPrivate", "sections", oldSectionFields)) {
    const result = await db.runTransaction(async (tx) => {
      const section = await read(tx, "sections", id);
      const priv = await read(tx, "classPrivate", id);
      const was = docs.get(`sections/${id}`);
      if (!section) return { conflict: "section no longer exists" };
      if (!priv) {
        if (oldSectionFields(section) || !was || !oldSectionFields(was)) return null;
        tx.update(ref("sections", id), Object.fromEntries(["joinCode", "roster"].filter((k) => has(was, k)).map((k) => [k, was[k]])));
        return { note: "private record missing, restored from the backup" };
      }
      if (priv.ownerEmail !== owner(section)) return { conflict: "private record has another owner" };
      if ((has(section, "roster") && !sameRoster(section.roster, priv.roster))
        || (has(section, "joinCode") && section.joinCode !== priv.joinCode)) {
        return { conflict: "section and private record differ" };
      }
      const pointer = priv.joinCode ? await read(tx, "joinCodes", priv.joinCode) : undefined;
      const patch = {};
      if (priv.joinCode) patch.joinCode = priv.joinCode;
      // Keep the original list shape when nothing in it changed.
      if (was && has(was, "roster") && sameRoster(was.roster, priv.roster)) patch.roster = was.roster;
      else if (priv.roster?.length || has(was, "roster")) patch.roster = priv.roster || [];
      if (Object.keys(patch).length) tx.update(ref("sections", id), patch);
      if (pointer?.sectionId === id) tx.update(ref("joinCodes", priv.joinCode), { names: FieldValue.delete() });
      tx.delete(ref("classPrivate", id));
      return {};
    });
    settle("sections", id, result);
    onWritten?.(id);
  }

  for (const id of ids("quizItems", "assignments", oldQuizFields)) {
    const result = await db.runTransaction(async (tx) => {
      const a = await read(tx, "assignments", id);
      const items = await read(tx, "quizItems", id);
      const was = docs.get(`assignments/${id}`);
      if (!a) return { conflict: "assignment no longer exists" };
      if (!items && (oldQuizFields(a) || !was || !oldQuizFields(was))) return null;
      if (items && items.ownerEmail !== owner(a)) return { conflict: "private record has another owner" };
      if (items && oldQuizFields(a) && !same(a.quiz.questions, items.questions)) {
        return { conflict: "assignment and private record differ" };
      }
      const section = a.sectionId ? await read(tx, "sections", a.sectionId) : undefined;
      const { questionCount, ...quiz } = a.quiz || {};
      tx.update(ref("assignments", id), { quiz: { ...quiz, questions: items ? items.questions : was.quiz.questions } });
      if (items) tx.delete(ref("quizItems", id));
      if (section) tx.update(ref("sections", a.sectionId), marker(id)); // students refetch
      return items ? {} : { note: "private record missing, restored from the backup" };
    });
    settle("assignments", id, result);
    onWritten?.(id);
  }
  return report;
}

// ---------- command line ----------
function print(title, list) {
  console.log(`${title}: ${list.length}`);
  for (const x of list) console.log(`  ${typeof x === "string" ? x : `${x.id}: ${x.reason || x.note || x.problem}`}`);
}

if (isMain(import.meta.url)) {
  const args = parseArgs();
  try {
    if (args.undo) {
      if (args.undo === true) throw new Error("--undo needs the backup file.");
      const r = await runUndo({ file: args.undo, live: !!args.live });
      print("Sections restored", r.sections);
      print("Quizzes restored", r.assignments);
      print("Notes", r.notes);
      print("Conflicts (left unchanged)", r.conflicts);
      if (r.conflicts.length) process.exitCode = 1;
    } else {
      const r = await runMove({
        apply: !!args.apply,
        backupDir: typeof args["backup-dir"] === "string" ? args["backup-dir"] : undefined,
        live: !!args.live,
      });
      console.log(r.apply ? "Applied." : "Dry run: nothing was written.");
      if (r.backupFile) console.log(`Backup: ${r.backupFile}`);
      print(r.apply ? "Sections moved" : "Sections to move", r.sections.move);
      print(r.apply ? "Quizzes moved" : "Quizzes to move", r.assignments.move);
      print("Sections skipped", r.sections.skip);
      print("Quizzes skipped", r.assignments.skip);
      print("Notes", r.notes);
      print("Still on open records", r.stillOnOpenRecords);
      print("Mismatches", r.mismatches);
      if (r.mismatches.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
