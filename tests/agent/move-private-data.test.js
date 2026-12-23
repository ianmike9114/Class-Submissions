// tools/lms-agent/move-private-data.mjs against the Firestore EMULATOR only.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Timestamp } from "firebase-admin/firestore";

const OWNER = "owner@example.com";
const OTHER = "other@example.com";
process.env.LMS_OWNER_EMAIL = OWNER;
const SCRIPT = "tools/lms-agent/move-private-data.mjs";

let db, move;
const tmp = () => mkdtempSync(join(tmpdir(), "lms-move-"));
const set = (path, data) => db.doc(path).set(data);
const get = async (path) => (await db.doc(path).get()).data();
const everything = async () => {
  const out = {};
  for (const col of ["sections", "assignments", "joinCodes", "classPrivate", "quizItems"]) {
    for (const d of (await db.collection(col).get()).docs) out[d.ref.path] = d.data();
  }
  return out;
};
const writeTimes = async () => {
  const out = [];
  for (const col of ["sections", "assignments", "joinCodes", "classPrivate", "quizItems"]) {
    for (const d of (await db.collection(col).get()).docs) out.push(`${d.ref.path}@${d.updateTime.toMillis()}.${d.updateTime.nanoseconds}`);
  }
  return out.sort();
};

const roster = [{ name: "PEDRO PENDUKO", gender: "Male" }, { name: "MARIA MAKILING", gender: "Female" }];
const questions = [1, 2, 3, 4, 5].map((i) => ({ id: `q${i}`, type: "tf", prompt: `Secret item ${i}` }));
const quiz = { secondsPerItem: 60, drawCount: 0, oneWay: true, questions };

beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run via `npm run test:agent` (emulator required).");
  ({ db } = await import("../../tools/lms-agent/admin.mjs"));
  move = await import("../../tools/lms-agent/move-private-data.mjs");
});

beforeEach(async () => {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const proj = process.env.GCLOUD_PROJECT || "demo-lms-agent";
  await fetch(`http://${host}/emulator/v1/projects/${proj}/databases/(default)/documents`, { method: "DELETE" });
  await set("sections/s1", { ownerEmail: OWNER, subjectId: "x", sectionName: "A", joinCode: "AAAAAA", roster, assignmentsVersion: 1 });
  await set("joinCodes/AAAAAA", { sectionId: "s1", ownerEmail: OWNER });
  // An older section: plain string list, another teacher.
  await set("sections/s2", { ownerEmail: OTHER, subjectId: "y", sectionName: "B", joinCode: "BBBBBB", roster: ["Juan Tamad"] });
  await set("joinCodes/BBBBBB", { sectionId: "s2", ownerEmail: OTHER });
  await set("assignments/qz", { ownerEmail: OWNER, sectionId: "s1", title: "Quiz", allowedFileTypes: "quiz", createdAt: Timestamp.fromMillis(5), quiz });
  await set("assignments/essay", { ownerEmail: OWNER, sectionId: "s1", title: "Essay", allowedFileTypes: "document" });
});

const apply = (over = {}) => move.runMove({ apply: true, backupDir: tmp(), ...over });
const expectMoved = async () => {
  expect(await get("sections/s1")).not.toHaveProperty("roster");
  expect(await get("sections/s1")).not.toHaveProperty("joinCode");
  expect(await get("classPrivate/s1")).toEqual({ ownerEmail: OWNER, joinCode: "AAAAAA", roster });
  expect(await get("joinCodes/AAAAAA")).toEqual({ sectionId: "s1", ownerEmail: OWNER, names: ["PEDRO PENDUKO", "MARIA MAKILING"] });
  expect(await get("classPrivate/s2")).toEqual({ ownerEmail: OTHER, joinCode: "BBBBBB", roster: ["Juan Tamad"] });
  expect((await get("joinCodes/BBBBBB")).names).toEqual(["Juan Tamad"]);
  expect(await get("quizItems/qz")).toEqual({ ownerEmail: OWNER, questions });
  expect((await get("assignments/qz")).quiz).toEqual({ secondsPerItem: 60, drawCount: 0, oneWay: true, questionCount: 5 });
};

describe("dry run", () => {
  it("writes nothing and prints ids and counts only", async () => {
    const before = await writeTimes();
    const r = await move.runMove({});
    expect(r.sections.move).toEqual(["s1", "s2"]);
    expect(r.assignments.move).toEqual(["qz"]);
    expect(await writeTimes()).toEqual(before);
    const out = spawnSync(process.execPath, [SCRIPT], { env: process.env, encoding: "utf8" });
    expect(out.status).toBe(0);
    expect(out.stdout).toMatch(/Dry run/);
    expect(out.stdout).toContain("s1");
    expect(out.stdout).not.toMatch(/PEDRO|Juan|Secret item|AAAAAA|BBBBBB/);
    expect(await writeTimes()).toEqual(before);
  });
});

describe("apply", () => {
  it("backs up, moves, bumps the class markers and verifies", async () => {
    const dir = tmp();
    const r = await apply({ backupDir: dir });
    expect(r.mismatches).toEqual([]);
    await expectMoved();
    const sec = await get("sections/s1");
    expect(sec.assignmentsVersion).toBeGreaterThan(1);
    expect(sec.assignmentVersions.qz).toBe(sec.assignmentsVersion);
    const [file] = readdirSync(dir);
    const backup = JSON.parse(readFileSync(join(dir, file), "utf8"));
    expect(r.backupFile).toBe(join(dir, file));
    expect(backup.docs["sections/s1"].roster).toEqual(roster);
    expect(backup.docs["assignments/qz"].quiz.questions).toEqual(questions);
    expect(backup.docs["classPrivate/s1"]).toBeNull();
  });

  it("creates a missing join code record and moves the class", async () => {
    await db.doc("joinCodes/AAAAAA").delete();
    const r = await apply();
    expect(r.sections.skip).toEqual([]);
    expect(r.mismatches).toEqual([]);
    expect(r.notes).toEqual([{ id: "s1", note: "join code record created" }]);
    await expectMoved();
  });

  it("does nothing the second time", async () => {
    await apply();
    const before = await writeTimes();
    const dir = tmp();
    const r = await apply({ backupDir: dir });
    expect(r.sections.move).toEqual([]);
    expect(r.assignments.move).toEqual([]);
    expect(await writeTimes()).toEqual(before);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("can be run again after being interrupted", async () => {
    let n = 0;
    await expect(apply({ onWritten: () => { if (++n === 2) throw new Error("cut"); } })).rejects.toThrow("cut");
    // What was written is complete; the rest is untouched.
    expect((await get("assignments/qz")).quiz.questions).toEqual(questions);
    expect((await apply()).mismatches).toEqual([]);
    await expectMoved();
  });

  it("skips and reports what looks wrong", async () => {
    await set("sections/noPointer", { ownerEmail: OWNER, joinCode: "NOPTR1", roster: ["A B"] });
    await set("sections/shared", { ownerEmail: OWNER, joinCode: "AAAAAA", roster: ["C D"] });
    await set("sections/foreign", { ownerEmail: OWNER, joinCode: "FRGN11", roster: ["E F"] });
    await set("joinCodes/FRGN11", { sectionId: "foreign", ownerEmail: OTHER });
    await set("sections/badPriv", { ownerEmail: OWNER, roster: ["G H"] });
    await set("classPrivate/badPriv", { ownerEmail: OTHER, joinCode: "", roster: [] });
    await set("assignments/empty", { ownerEmail: OWNER, sectionId: "s1", allowedFileTypes: "quiz", quiz: { questions: [] } });
    await set("assignments/running", { ownerEmail: OWNER, sectionId: "s1", allowedFileTypes: "quiz", quiz });
    await set("quizAttempts/running_u1", { assignmentId: "running", studentUID: "u1", startedAt: Timestamp.now() });
    await set("quizAttempts/qz_u2", { assignmentId: "qz", studentUID: "u2", startedAt: Timestamp.now() });
    await set("submissions/qz_u2", { assignmentId: "qz", studentUID: "u2" }); // already handed in
    const r = await apply();
    const why = Object.fromEntries([...r.sections.skip, ...r.assignments.skip].map((x) => [x.id, x.reason]));
    expect(why.shared).toMatch(/another section/);
    expect(why.foreign).toMatch(/owner/);
    expect(why.badPriv).toMatch(/owner/);
    expect(why.empty).toMatch(/no questions/);
    expect(why.running).toMatch(/running/);
    expect(Object.keys(why)).toHaveLength(5);
    expect((await get("classPrivate/noPointer")).roster).toEqual(["A B"]);
    expect((await get("assignments/running")).quiz.questions).toEqual(questions);
    expect(r.stillOnOpenRecords.sort()).toEqual(["assignments/running", "sections/badPriv", "sections/foreign", "sections/shared"]);
    expect(r.mismatches).toEqual([]);
    await expectMoved();
  });

  it("never overwrites a newer private record", async () => {
    const newer = { ownerEmail: OWNER, joinCode: "AAAAAA", roster: [{ name: "NEW NAME", gender: "" }] };
    const newQuestions = [{ id: "n1", type: "tf", prompt: "Newer" }];
    await set("classPrivate/s1", newer);
    await set("quizItems/qz", { ownerEmail: OWNER, questions: newQuestions });
    const r = await apply();
    expect(r.notes.map((n) => n.id).sort()).toEqual(["qz", "s1"]);
    expect(await get("classPrivate/s1")).toEqual(newer);
    expect((await get("joinCodes/AAAAAA")).names).toEqual(["NEW NAME"]);
    expect((await get("quizItems/qz")).questions).toEqual(newQuestions);
    expect((await get("assignments/qz")).quiz.questionCount).toBe(1);
    expect(await get("sections/s1")).not.toHaveProperty("roster");
    expect(r.mismatches).toEqual([]);
  });
});

describe("undo", () => {
  const original = async () => {
    const all = await everything();
    delete all["sections/s1"].assignmentsVersion;
    delete all["sections/s1"].assignmentVersions;
    return all;
  };

  it("puts everything back as it was", async () => {
    const before = await original();
    const { backupFile } = await apply();
    const r = await move.runUndo({ file: backupFile });
    expect(r.conflicts).toEqual([]);
    expect(await original()).toEqual(before);
    expect((await get("sections/s1")).assignmentsVersion).toBeGreaterThan(1);
  });

  it("keeps what teachers changed or created after the move, and can be run again", async () => {
    const { backupFile } = await apply();
    const edited = [...roster, { name: "NEW PUPIL", gender: "" }];
    await db.doc("classPrivate/s1").update({ roster: edited });
    const newQuestions = [...questions, { id: "q6", type: "tf", prompt: "Added" }];
    await db.doc("quizItems/qz").update({ questions: newQuestions });
    // Made with the new page after the move.
    await set("sections/s9", { ownerEmail: OWNER, sectionName: "New" });
    await set("classPrivate/s9", { ownerEmail: OWNER, joinCode: "NEWNEW", roster: ["Z Z"] });
    await set("joinCodes/NEWNEW", { sectionId: "s9", ownerEmail: OWNER, names: ["Z Z"] });
    await set("assignments/q9", { ownerEmail: OWNER, sectionId: "s9", allowedFileTypes: "quiz", quiz: { secondsPerItem: 30, questionCount: 5 } });
    await set("quizItems/q9", { ownerEmail: OWNER, questions });

    let n = 0;
    await expect(move.runUndo({ file: backupFile, onWritten: () => { if (++n === 2) throw new Error("cut"); } })).rejects.toThrow("cut");
    expect((await move.runUndo({ file: backupFile })).conflicts).toEqual([]);

    expect((await get("sections/s1")).roster).toEqual(edited);
    expect((await get("sections/s2")).roster).toEqual(["Juan Tamad"]);
    expect((await get("sections/s9"))).toMatchObject({ joinCode: "NEWNEW", roster: ["Z Z"] });
    expect((await get("assignments/qz")).quiz.questions).toEqual(newQuestions);
    expect((await get("assignments/q9")).quiz).toEqual({ secondsPerItem: 30, questions });
    expect((await db.collection("classPrivate").get()).size).toBe(0);
    expect((await db.collection("quizItems").get()).size).toBe(0);
    expect(await get("joinCodes/NEWNEW")).not.toHaveProperty("names");
  });

  it("reports a conflict and changes nothing when both places differ", async () => {
    const { backupFile } = await apply();
    await db.doc("sections/s1").update({ roster: ["Typed On The Old Page"] });
    const r = await move.runUndo({ file: backupFile });
    expect(r.conflicts.map((c) => c.id)).toEqual(["s1"]);
    expect((await get("sections/s1")).roster).toEqual(["Typed On The Old Page"]);
    expect((await get("classPrivate/s1")).roster).toEqual(roster);
  });
});

describe("guards", () => {
  const env = (over) => {
    const e = { ...process.env, ...over };
    delete e.LMS_ADMIN_KEY;
    return e;
  };
  it("refuses to write without the emulator unless --live is given", () => {
    for (const args of [["--apply", "--backup-dir", tmp()], ["--undo", "x.json"]]) {
      const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: env({ FIRESTORE_EMULATOR_HOST: "" }), encoding: "utf8" });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/--live/);
    }
  });
  it("needs a backup folder outside the repository", async () => {
    const before = await writeTimes();
    await expect(move.runMove({ apply: true })).rejects.toThrow(/--backup-dir/);
    await expect(move.runMove({ apply: true, backupDir: "tests/out" })).rejects.toThrow(/outside/);
    await expect(move.runMove({ apply: true, backupDir: "." })).rejects.toThrow(/outside/);
    expect(await writeTimes()).toEqual(before);
  });
});

describe("weekly backup", () => {
  it("includes the private records", async () => {
    const { runBackup } = await import("../../tools/lms-agent/backup.mjs");
    await apply();
    const r = await runBackup({ dir: tmp() });
    const data = JSON.parse(readFileSync(join(r.outPath, "data.json"), "utf8"));
    expect(data.classPrivate.s1.roster).toEqual(roster);
    expect(data.quizItems.qz.questions).toEqual(questions);
  });
});
