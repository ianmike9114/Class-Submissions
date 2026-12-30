// Check all and Undo on the Firestore EMULATOR, with a made-up Claude and made-up work.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const OWNER = "owner@example.com";
process.env.LMS_OWNER_EMAIL = OWNER;

let db, Timestamp, jobs, check, sweeper, keys;
beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run via `npm run test:agent` (emulator required).");
  ({ db } = await import("../../tools/lms-agent/admin.mjs"));
  ({ Timestamp } = await import("firebase-admin/firestore"));
  jobs = await import("../../tools/lms-helper/jobs.mjs");
  check = await import("../../tools/lms-helper/check-job.mjs");
  sweeper = await import("../../tools/lms-helper/sweep.mjs");
  keys = await import("../../tools/lms-agent/answer-key.mjs");
});

const tmp = () => mkdtempSync(join(tmpdir(), "lms-check-"));
const ID = "C".repeat(20);
const UNDO = "U".repeat(20);
const SHEET = "https://docs.google.com/document/d/SHEETSHEET123/edit";
const ref = (id = ID) => db.collection("agentJobs").doc(id);
const job = async (id = ID) => (await ref(id).get()).data();
const review = async () => (await db.collection("agentReviews").doc(ID).get()).data();
const doc = async (id) => (await db.collection("submissions").doc(id).get()).data();
let dirs, calls;

beforeEach(async () => {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const project = process.env.GCLOUD_PROJECT || "demo-lms-agent";
  await fetch(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" });
  process.env.LMS_PRIVATE_DIR = tmp();
  const root = tmp();
  dirs = { jobsDir: join(root, "jobs"), checksDir: join(root, "checks"), undoDir: join(root, "undo") };
  calls = [];
  await db.collection("sections").doc("sec1").set({ ownerEmail: OWNER, sectionName: "Test A" });
  await assignment("as1");
});

const assignment = (id, over = {}) => db.collection("assignments").doc(id).set({ sectionId: "sec1", title: id, totalPoints: 50, ownerEmail: OWNER, instructionsLink: SHEET, ...over });
// The "photo" is a word the fake Claude reads.
const photo = (word) => `data:image/jpeg;base64,${Buffer.from(word).toString("base64")}`;
const sub = async (id, word, over = {}) => {
  await db.collection("submissions").doc(id).set({
    assignmentId: "as1", studentUID: `uid-${id}`, studentName: `Learner ${id}`, photoPages: [photo(`${word} ${id}`)],
    status: "pending", submittedAt: 1, ownerEmail: OWNER, ...over,
  });
  await db.collection("enrollments").doc(`en-${id}`).set({ studentUID: `uid-${id}`, sectionId: "sec1", ownerEmail: OWNER });
};
const fetchImpl = async () => new Response("Part I has 10 items.", { status: 200, headers: { "content-type": "text/plain" } });
const DONE = { full: 10, half: 5, blur: 0, over: 11 };
const run = (limitAfter = Infinity) => async ({ prompt, cwd, tools }) => {
  const files = readdirSync(cwd).sort();
  const word = files.includes("photo-1.jpg") ? readFileSync(join(cwd, "photo-1.jpg"), "utf8") : "sheet";
  calls.push({ prompt, files, word, tools });
  if (word === "sheet") return { ok: true, data: { parts: [{ part: "Part I", total: 10 }] } };
  if (calls.filter((c) => c.word !== "sheet").length > limitAfter) return { ok: false, kind: "limit" };
  const kind = word.split(" ")[0];
  return { ok: true, data: { problem: kind === "blur" ? "unreadable" : "none", parts: [{ n: 1, done: DONE[kind] }], confidence: 0.95, feedback: "", triesToInstruct: false } };
};
const asked = () => calls.filter((c) => c.word !== "sheet").map((c) => c.word.split(" ")[1]);

const newJob = (id, over) => ref(id).set({ ownerEmail: OWNER, uid: "u", type: "checkAll", sectionId: "sec1", state: "waiting", params: {}, createdAt: new Date(), updatedAt: new Date(), ...over });
const later = () => Date.now() + 26 * 60000;
const go = (over = {}, { id = ID, limit, clock } = {}) => jobs.runJob(ref(id), {
  jobsDir: dirs.jobsDir, runId: `run-${Math.random()}`,
  handlers: { checkAll: check.checkAll({ ...dirs, run: run(limit), fetchImpl }), undoPublish: check.undoPublish(dirs) },
  senders: { checkAll: check.publishCheck({ ...dirs, clock }) },
  ...over,
});
const crashAt = (name, nth = 1) => { let n = 0; return (at) => { if (at === name && ++n === nth) throw new Error("power cut"); }; };
const approve = async () => ref().update({ state: "approved", approvedHash: (await job()).previewHash, approvedAt: Timestamp.now(), approvedReviewRev: (await review()).rev });
const edit = async (id, patch) => {
  const r = await review();
  await db.collection("agentReviews").doc(ID).update({ rows: r.rows.map((x) => (x.id === id ? { ...x, ...patch } : x)), rev: r.rev + 1 });
};
const rowOf = async (id) => (await review()).rows.find((r) => r.id === id);
const checked = async () => { await newJob(ID); expect(await go()).toBe("ready"); };
const undoJob = async (id = UNDO, over = {}) => { await newJob(id, { type: "undoPublish", params: { jobId: ID }, ...over }); return go({}, { id }); };
const six = async () => {
  await assignment("as2");
  for (const id of ["a1", "a2", "a3"]) await sub(id, "full");
  for (const id of ["b1", "b2", "b3"]) await sub(id, "full", { assignmentId: "as2" });
};
const ALL = ["a1", "a2", "a3", "b1", "b2", "b3"];
const statuses = async (ids = ALL) => Promise.all(ids.map(async (id) => (await doc(id)).status));

describe("check", () => {
  it("scores full and partial, skips the unreadable, and changes no submission", async () => {
    await sub("s1", "full"); await sub("s2", "half"); await sub("s3", "blur");
    await checked();
    expect((await rowOf("s1"))).toMatchObject({ action: "publish", score: 50, done: 10, total: 10 });
    expect((await rowOf("s2"))).toMatchObject({ action: "publish", score: 25, feedback: "Part I is not complete, so the score is partial." });
    expect((await rowOf("s3"))).toMatchObject({ action: "skip", reason: "Photo could not be read" });
    expect(await statuses(["s1", "s2", "s3"])).toEqual(["pending", "pending", "pending"]);
    expect((await job()).preview).toMatchObject({ learners: 3, toPublish: 2, sectionName: "Test A" });
    for (const c of calls) {
      expect(c.prompt).not.toMatch(/Learner|uid-/);
      expect(c.files.filter((f) => f === "meta.json")).toEqual([]);
      expect(c.tools).toBe("Read");
    }
    expect(calls.every((c) => c.files.length === 1)).toBe(true); // one learner's photo, or the sheet
    expect(JSON.stringify(await review())).not.toMatch(/base64|http/);
    expect(existsSync(join(dirs.jobsDir, ID))).toBe(false);
    expect(readdirSync(join(dirs.checksDir, ID, "as1", "s1"))).toEqual(["meta.json"]);
  });

  it("takes parts from the saved key and never shows Claude an answer", async () => {
    keys.saveKey("as1", { parts: [{ part: "Part I", total: 2, items: [{ label: "I-1", answer: "secretword" }, { label: "I-2", answer: "hiddenword" }] }] });
    await sub("s1", "blur");
    await checked();
    expect(calls.every((c) => !/secretword|hiddenword/.test(c.prompt) && c.word !== "sheet")).toBe(true);
  });

  it("never lets an impossible count or a by-hand task through", async () => {
    await assignment("as2", { component: "performance" });
    await sub("s1", "over"); await sub("p1", "full", { assignmentId: "as2" });
    await checked();
    expect(await rowOf("s1")).toMatchObject({ action: "skip", score: null, reason: "Claude's answer could not be used" });
    expect(await rowOf("p1")).toMatchObject({ action: "skip", reason: "Performance or video work. Check by hand." });
    expect(asked()).toEqual(["s1", "s1"]);
  });

  it("keeps finished rows when the limit runs out, and needs help when none finished", async () => {
    for (const id of ["s1", "s2", "s3", "s4"]) await sub(id, "full");
    await newJob(ID);
    expect(await go({}, { limit: 2 })).toBe("ready");
    const rows = (await review()).rows;
    expect(rows.filter((r) => r.action === "publish")).toHaveLength(2);
    expect(rows.filter((r) => r.reason === "Not checked: Claude limit reached")).toHaveLength(2);
    calls = [];
    await newJob("L".repeat(20));
    expect(await go({}, { id: "L".repeat(20), limit: 0 })).toBe("needs");
  });

  it("gives one locked row for a broken activity and finishes the others", async () => {
    await assignment("as2");
    await sub("s1", "full"); await sub("bad id", "full", { assignmentId: "as2" });
    await checked();
    const rows = (await review()).rows;
    expect(rows.find((r) => r.activityId === "as2")).toMatchObject({ locked: true, action: "skip" });
    expect(rows.find((r) => r.id === "s1").action).toBe("publish");
  });

  it.each(["started", "pulled", "counted", "kept"])("finishes after a crash at '%s' without asking again", async (point) => {
    await sub("s1", "full"); await sub("s2", "full");
    await newJob(ID);
    await expect(go({ at: crashAt(point) })).rejects.toThrow("power cut");
    expect(await go({ now: later() })).toBe("ready");
    expect(asked().sort()).toEqual(["s1", "s2"]);
    expect((await review()).rows).toHaveLength(2);
  });

  it("asks again about work resubmitted during the crash", async () => {
    await sub("s1", "full");
    await newJob(ID);
    await expect(go({ at: crashAt("counted") })).rejects.toThrow("power cut");
    await sub("s1", "half");
    expect(await go({ now: later() })).toBe("ready");
    expect(asked()).toEqual(["s1", "s1"]);
    expect((await rowOf("s1")).score).toBe(25);
  });
});

describe("publish and undo", () => {
  it("publishes the teacher's changes, then one undo takes all of it back", async () => {
    await sub("s1", "full"); await sub("s2", "half"); await sub("s3", "blur");
    await checked();
    await edit("s2", { score: 40, feedback: "Finish Part I." });
    await edit("s3", { action: "publish", score: 0, feedback: "" });
    await approve();
    expect(await go()).toBe("done");
    expect((await doc("s2")).finalGrade).toEqual({ score: 40, feedback: "Finish Part I." });
    expect((await doc("s3")).finalGrade.score).toBe(0);
    expect(await job()).toMatchObject({ undoable: true, result: { published: 3, changed: 0, skipped: 0, notPublished: 0 } });
    expect(await review()).toBeUndefined();
    expect(existsSync(join(dirs.checksDir, ID))).toBe(false);
    expect(await undoJob()).toBe("done");
    expect(await statuses(["s1", "s2", "s3"])).toEqual(["pending", "pending", "pending"]);
    expect(await job()).toMatchObject({ undoable: false, result: { undoneBy: UNDO } });
    expect((await job(UNDO)).result).toEqual({ restored: 3, already: 0, changed: 0 });
    expect(existsSync(join(dirs.undoDir, `${ID}.jsonl`))).toBe(true);
  });

  it.each([["claimed", 1], ["checked", 1], ["marked", 1], ["row", 1], ["published", 1], ["beforeDone", 1]])(
    "Undo covers every row after a crash at '%s' and a retry", async (point, nth) => {
      await six();
      await checked();
      await approve();
      await expect(go({ at: crashAt(point, nth) })).rejects.toThrow("power cut");
      expect(await go({ now: later() })).toBe("done");
      expect((await job()).result.published).toBe(6);
      expect(readdirSync(dirs.undoDir)).toEqual([`${ID}.jsonl`]);
      expect(await undoJob()).toBe("done");
      expect((await job(UNDO)).result.restored).toBe(6);
      expect(await statuses()).toEqual(ALL.map(() => "pending"));
    });

  it("never scores work changed after the check, even a row the teacher edited", async () => {
    await sub("s1", "full"); await sub("s2", "full");
    await checked();
    await edit("s2", { score: 45 });
    await db.collection("submissions").doc("s2").update({ photoPages: [photo("half s2")] }); // same submittedAt
    await approve();
    expect(await go()).toBe("done");
    expect((await doc("s2")).status).toBe("pending");
    expect((await doc("s2")).finalGrade).toBeUndefined();
    expect((await job()).result).toMatchObject({ published: 1, changed: 1 });
  });

  it("publishes nothing when the table changed after the approval", async () => {
    await sub("s1", "full");
    await checked();
    await approve();
    await edit("s1", { score: 1 });
    expect(await go()).toBe("skipped");
    expect((await job()).state).toBe("needs");
    expect((await doc("s1")).status).toBe("pending");
  });

  it("publishes no new score past 24 hours, and still undoes the ones that went out", async () => {
    await six();
    await checked();
    await approve();
    await expect(go({ at: crashAt("row", 3) })).rejects.toThrow("power cut");
    expect(await go({ now: later() }, { clock: () => Date.now() + 25 * 3600000 })).toBe("done");
    expect((await job()).result.published).toBe(3);
    expect((await statuses()).filter((s) => s === "published")).toHaveLength(3);
    await undoJob();
    expect(await statuses()).toEqual(ALL.map(() => "pending"));
  });

  it("finishes an undo that crashed midway, leaves later changes, and does nothing twice", async () => {
    for (const id of ["s1", "s2", "s3"]) await sub(id, "full");
    await checked();
    await approve();
    await go();
    await db.collection("submissions").doc("s3").update({ finalGrade: { score: 7, feedback: "by hand" } });
    await newJob(UNDO, { type: "undoPublish", params: { jobId: ID } });
    await expect(go({ at: crashAt("restored") }, { id: UNDO })).rejects.toThrow("power cut");
    expect(await go({ now: later() }, { id: UNDO })).toBe("done");
    expect((await job(UNDO)).result).toEqual({ restored: 1, already: 1, changed: 1 });
    expect((await doc("s3")).finalGrade.score).toBe(7);
    await undoJob("V".repeat(20));
    expect((await job("V".repeat(20))).result.restored).toBe(0);
  });

  it("refuses an undo for another class, or of a check that is not done", async () => {
    await sub("s1", "full");
    await checked();
    expect(await undoJob()).toBe("needs");
    await db.collection("sections").doc("sec2").set({ ownerEmail: OWNER });
    await approve();
    await go();
    expect(await undoJob("V".repeat(20), { sectionId: "sec2" })).toBe("needs");
    expect((await doc("s1")).status).toBe("published");
  });
});

describe("sweep", () => {
  const sweep = (hours = 0) => sweeper.sweep({ ...dirs, now: Date.now() + hours * 3600000 });

  it("removes a table and its folder after 48 hours", async () => {
    await sub("s1", "full");
    await checked();
    await sweep(1);
    expect(await review()).toBeDefined();
    await sweep(49);
    expect(await review()).toBeUndefined();
    expect(await job()).toMatchObject({ state: "needs" });
    expect((await job()).previewHash).toBeUndefined();
  });

  it("removes the table of a cancelled check, and ends a half-published one as done", async () => {
    await six();
    await checked();
    await approve();
    await expect(go({ at: crashAt("row", 2) })).rejects.toThrow("power cut");
    await ref().update({ state: "needs" });
    await sweep(49);
    expect(await job()).toMatchObject({ state: "done", undoable: true, result: { published: 2 } });
    expect(await review()).toBeUndefined();
    expect(existsSync(join(dirs.checksDir, ID))).toBe(false);
    expect(existsSync(join(dirs.undoDir, `${ID}.jsonl`))).toBe(true);
    await sweep(8 * 24);
    expect((await job()).undoable).toBe(false);
  });
});

describe("a publish that stops before its first score", () => {
  it("can be cancelled when it wakes up more than a day later", async () => {
    await sub("s1", "full");
    await checked();
    await approve();
    await expect(go({ at: crashAt("claimed") })).rejects.toThrow("power cut");
    expect((await job()).sendStartedAt).toBeDefined();
    expect(await go({ now: Date.now() + 30 * 3600000 })).toBe("skipped");
    expect((await job()).state).toBe("needs");
    expect((await job()).sendStartedAt).toBeUndefined();
  });

  it("is cleared by the sweep", async () => {
    await sub("s1", "full");
    await checked();
    await ref().update({ state: "needs", sendStartedAt: Timestamp.now() });
    await sweeper.sweep({ ...dirs, now: Date.now() + 49 * 3600000 });
    expect(await review()).toBeUndefined();
    expect((await job()).sendStartedAt).toBeUndefined();
  });

  it("keeps the table and asks for a retry when an activity fails", async () => {
    await sub("s1", "full");
    await checked();
    await approve();
    // The key file turns unreadable after the check.
    mkdirSync(join(keys.answerKeyPath("as1"), ".."), { recursive: true });
    writeFileSync(keys.answerKeyPath("as1"), "not json");
    expect(await go()).toBe("needs");
    expect(await review()).toBeDefined();
    expect(existsSync(join(dirs.checksDir, ID))).toBe(true);
    expect((await doc("s1")).status).toBe("pending");
  });
});
