// Tests for tools/lms-agent against the Firestore EMULATOR only (never live).
// The suite refuses to run without FIRESTORE_EMULATOR_HOST (guard below).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Timestamp } from "firebase-admin/firestore";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const OWNER = "owner@example.com";
const OTHER = "other@example.com";
process.env.LMS_OWNER_EMAIL = OWNER;

let db, post, pull, publish, undo, upload, cap, keys;
const tmp = () => mkdtempSync(join(tmpdir(), "lms-agent-"));
process.env.LMS_PRIVATE_DIR = tmp(); // answer keys of this run only

beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run via `npm run test:agent` (emulator required).");
  ({ db } = await import("../../tools/lms-agent/admin.mjs"));
  post = await import("../../tools/lms-agent/post-material.mjs");
  pull = await import("../../tools/lms-agent/subs-pull.mjs");
  publish = await import("../../tools/lms-agent/grade-publish.mjs");
  undo = await import("../../tools/lms-agent/grade-undo.mjs");
  upload = await import("../../tools/lms-agent/drive-upload.mjs");
  cap = await import("../../tools/lms-agent/cap.mjs");
  keys = await import("../../tools/lms-agent/answer-key.mjs");
});

beforeEach(async () => {
  process.env.LMS_PRIVATE_DIR = tmp();
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const proj = process.env.GCLOUD_PROJECT || "demo-lms-agent";
  await fetch(`http://${host}/emulator/v1/projects/${proj}/databases/(default)/documents`, { method: "DELETE" });
  await db.collection("sections").doc("sec1").set({ subjectId: "subj1", sectionName: "A", ownerEmail: OWNER });
  await db.collection("sections").doc("secX").set({ subjectId: "subjX", sectionName: "X", ownerEmail: OTHER });
  await db.collection("assignments").doc("as1").set({ sectionId: "sec1", subjectId: "subj1", title: "Act 1", totalPoints: 50, ownerEmail: OWNER, instructions: "do it" });
  await db.collection("assignments").doc("as2").set({ sectionId: "sec1", subjectId: "subj1", title: "Act 2", totalPoints: 20, ownerEmail: OWNER });
  await db.collection("enrollments").doc("en1").set({ studentUID: "stu1", sectionId: "sec1", ownerEmail: OWNER });
});

const sub = (id, over = {}) => db.collection("submissions").doc(id).set({
  assignmentId: "as1", studentUID: "stu1", studentName: "Stu One", link: "", photoPages: [], status: "pending", submittedAt: 1, ownerEmail: OWNER, ...over,
});

describe("post-material", () => {
  it("writes the material shape and the section marker", async () => {
    const r = await post.postMaterial({ section: "sec1", title: "Module 1", link: "https://drive.google.com/x", lesson: "L1", allowDownload: true });
    const a = (await db.collection("assignments").doc(r.id).get()).data();
    expect(a).toMatchObject({ subjectId: "subj1", sectionId: "sec1", title: "Module 1", type: "material", lesson: "L1", instructions: "", instructionsLink: "https://drive.google.com/x", allowDownload: true, protectFile: false, ownerEmail: OWNER });
    expect(typeof a.createdAt).toBe("number");
    expect(a.totalPoints).toBeUndefined();
    const sec = (await db.collection("sections").doc("sec1").get()).data();
    expect(typeof sec.assignmentsVersion).toBe("number");
    expect(typeof sec.assignmentVersions[r.id]).toBe("number");
  });
  it("refuses a section owned by someone else", async () => {
    await expect(post.postMaterial({ section: "secX", title: "t", link: "l" })).rejects.toThrow(/not owned/);
    expect((await db.collection("assignments").where("title", "==", "t").get()).size).toBe(0);
  });
  it("dry-run writes nothing", async () => {
    const r = await post.postMaterial({ section: "sec1", title: "D", link: "l", dryRun: true });
    expect(r.dryRun).toBe(true);
    expect((await db.collection("assignments").where("title", "==", "D").get()).size).toBe(0);
  });
  it("posts a submittable assignment with the site's graded fields", async () => {
    const r = await post.postMaterial({ section: "sec1", title: "Module 2", link: "https://drive.google.com/y", kind: "assignment", points: 50, component: "performance", due: "2026-11-20", noAnswerKey: true });
    const a = (await db.collection("assignments").doc(r.id).get()).data();
    expect(a).toMatchObject({ type: "assignment", totalPoints: 50, component: "performance", dueDate: "2026-11-20", allowedFileTypes: "document", uploadFolderLink: "", rubricReferenceLink: "", ownerEmail: OWNER });
  });
  it("rejects an assignment without valid points", async () => {
    await expect(post.postMaterial({ section: "sec1", title: "NP", link: "l", kind: "assignment", noAnswerKey: true })).rejects.toThrow(/--points/);
    await expect(post.postMaterial({ section: "sec1", title: "NP", link: "l", kind: "assignment", points: 10, due: "Nov 20", noAnswerKey: true })).rejects.toThrow(/--due/);
  });
});

describe("post-material: the section's topic list", () => {
  const topics = async (id = "sec1") => (await db.collection("sections").doc(id).get()).data().topics;
  const posts = async () => (await db.collection("assignments").where("sectionId", "==", "sec1").get()).size;
  const args = (over = {}) => ({ section: "sec1", title: "Loops", link: "https://drive.google.com/x", lesson: "Week 2 Day 1", ...over });
  beforeEach(() => db.collection("sections").doc("sec1").update({ topics: ["Week 10", "Week 1"] }));

  it("adds a new topic once, at the end", async () => {
    await post.postMaterial(args());
    await post.postMaterial(args({ title: "Loops 2" }));
    expect(await topics()).toEqual(["Week 10", "Week 1", "Week 2 Day 1"]);
  });
  it("does not double an existing topic", async () => {
    const r = await post.postMaterial(args({ lesson: "  Week 1 " }));
    expect(r.newTopic).toBe("");
    expect(await topics()).toEqual(["Week 10", "Week 1"]);
  });
  it("changes nothing for an empty lesson", async () => {
    await post.postMaterial(args({ lesson: "   " }));
    expect(await topics()).toEqual(["Week 10", "Week 1"]);
  });
  it("starts the list when the section has none", async () => {
    await db.collection("sections").doc("sec1").set({ subjectId: "subj1", sectionName: "A", ownerEmail: OWNER });
    await post.postMaterial(args());
    expect(await topics()).toEqual(["Week 2 Day 1"]);
  });
  it("a dry run names the topic and writes nothing", async () => {
    const before = await posts();
    const r = await post.postMaterial(args({ dryRun: true }));
    expect(r.newTopic).toBe("Week 2 Day 1");
    expect(await topics()).toEqual(["Week 10", "Week 1"]);
    expect(await posts()).toBe(before);
  });
  it("refuses another teacher's section", async () => {
    await expect(post.postMaterial(args({ section: "secX" }))).rejects.toThrow(/not owned/);
    expect(await topics("secX")).toBeUndefined();
  });
  it("says the post was made when only the topic could not be added", async () => {
    const before = await posts();
    const message = await post.postMaterial(args({ addTopicImpl: async () => { throw new Error("offline"); } })).catch((e) => e.message);
    expect(message).toMatch(/WAS posted/);
    expect(message).toMatch(/Do NOT post it again/);
    expect(message).toMatch(/Week 2 Day 1/);
    expect(await posts()).toBe(before + 1);
    const id = message.match(/doc id (\w+)/)[1];
    expect((await db.collection("sections").doc("sec1").get()).data().assignmentVersions[id]).toBeTypeOf("number");
  });
});

describe("post-material: --plan-day", () => {
  const args = (over = {}) => ({ section: "sec1", title: "Planned", link: "https://drive.google.com/p", ...over });
  const days = [{ id: "day000000001", week: 1, day: 3, topic: "Sample", competency: "", date: "", taught: false }];
  const count = async () => (await db.collection("assignments").get()).size;
  beforeEach(() => db.collection("lessonPlans").doc("sec1").set({ ownerEmail: OWNER, sectionId: "sec1", term: "2", days }));

  it.each(["day000000001", "Week 1 Day 3", "week 01 day 3"])("links the post for %s", async (planDay) => {
    const r = await post.postMaterial(args({ planDay }));
    expect(r.planDayLabel).toBe("Week 1 Day 3");
    expect((await db.collection("assignments").doc(r.id).get()).data().planDay).toBe("day000000001");
  });
  it("a dry run names the day and writes nothing", async () => {
    const before = await count();
    const r = await post.postMaterial(args({ planDay: "Week 1 Day 3", dryRun: true }));
    expect([r.planDayLabel, r.payload.planDay, await count()]).toEqual(["Week 1 Day 3", "day000000001", before]);
  });
  it("without the flag the payload has no planDay", async () => {
    const r = await post.postMaterial(args({ dryRun: true }));
    expect("planDay" in r.payload).toBe(false);
    expect(r.planDayLabel).toBe("");
  });
  it("posts nothing for an unknown day, a missing plan or another teacher's plan or section", async () => {
    const before = await count();
    await expect(post.postMaterial(args({ planDay: "Week 9 Day 1" }))).rejects.toThrow(/not in the lesson plan/);
    await expect(post.postMaterial(args({ planDay: "Week 1" }))).rejects.toThrow(/not in the lesson plan/);
    await expect(post.postMaterial(args({ section: "secX", planDay: "Week 1 Day 3" }))).rejects.toThrow(/not owned/);
    await db.collection("lessonPlans").doc("sec1").set({ ownerEmail: OTHER, days });
    await expect(post.postMaterial(args({ planDay: "day000000001" }))).rejects.toThrow(/not owned/);
    await db.collection("lessonPlans").doc("sec1").delete();
    await expect(post.postMaterial(args({ planDay: "day000000001" }))).rejects.toThrow(/no lesson plan/);
    expect(await count()).toBe(before);
  });
});

describe("cap", () => {
  it("drops 10 per return, floor 0", () => {
    expect(cap.maxAfterReturns(50, 0)).toBe(50);
    expect(cap.maxAfterReturns(50, 2)).toBe(30);
    expect(cap.maxAfterReturns(10, 5)).toBe(0);
  });
});

describe("subs-pull", () => {
  it("returns only pending subs of that assignment, decodes photos, records cap", async () => {
    const png = "data:image/png;base64," + Buffer.from("fakepng").toString("base64");
    await sub("s1", { photoPages: [png], returnCount: 1 });
    await sub("s2", { status: "published" });
    await sub("s3", { assignmentId: "as2" });
    await sub("s4", { ownerEmail: OTHER });
    const out = tmp();
    const r = await pull.pullSubs({ assignment: "as1", out });
    expect(r.results.map((x) => x.submissionId)).toEqual(["s1"]);
    expect(readdirSync(out).sort()).toEqual(["assignment.json", "flags.json", "s1"]);
    const meta = JSON.parse(readFileSync(join(out, "s1", "meta.json"), "utf8"));
    expect(meta.cap).toBe(40);
    expect(meta.photos).toEqual(["photo-1.png"]);
    expect(readFileSync(join(out, "s1", "photo-1.png"), "utf8")).toBe("fakepng");
    expect(JSON.stringify(meta)).not.toContain("base64");
  });
  it("fetches doc text, and records fetchError for an HTML sign-in page", async () => {
    await sub("s1", { link: "https://docs.google.com/document/d/ABCDEFGHIJ1234/edit" });
    await sub("s2", { link: "https://docs.google.com/document/d/PRIVATEDOC12345/edit" });
    const fetchImpl = async (url) => url.includes("ABCDEFGHIJ1234")
      ? new Response("hello work", { status: 200, headers: { "content-type": "text/plain" } })
      : new Response("<html>sign in</html>", { status: 200, headers: { "content-type": "text/html" } });
    const out = tmp();
    await pull.pullSubs({ assignment: "as1", out, fetchImpl });
    expect(readFileSync(join(out, "s1", "work.txt"), "utf8")).toBe("hello work");
    expect(JSON.parse(readFileSync(join(out, "s2", "meta.json"), "utf8")).fetchError).toMatch(/HTML/);
  });
  it("fingerprints the work: same work same hash, any change a new one", async () => {
    const png = "data:image/png;base64," + Buffer.from("p1").toString("base64");
    await sub("s1", { code: "a", demoLink: "d", photoPages: [png] });
    const hash = async () => {
      const out = tmp();
      await pull.pullSubs({ assignment: "as1", out, fetchImpl: async () => new Response("", { status: 404 }) });
      const h = JSON.parse(readFileSync(join(out, "s1", "meta.json"), "utf8")).contentHash;
      expect(JSON.parse(readFileSync(join(out, "flags.json"), "utf8")).versions.s1.contentHash).toBe(h);
      return h;
    };
    const first = await hash();
    expect(await hash()).toBe(first);
    const seen = new Set([first]);
    for (const patch of [{ code: "b" }, { demoLink: "e" }, { photoPages: ["data:image/png;base64," + Buffer.from("p2").toString("base64")] }]) {
      await db.collection("submissions").doc("s1").update(patch);
      seen.add(await hash());
    }
    expect(seen.size).toBe(4);
  });
  it("refuses an id that would leave the folder", async () => {
    await sub("bad id");
    await expect(pull.pullSubs({ assignment: "as1", out: tmp() })).rejects.toThrow(/folder name/);
  });
  it("refuses an assignment owned by someone else", async () => {
    await db.collection("assignments").doc("asX").set({ sectionId: "secX", title: "x", totalPoints: 10, ownerEmail: OTHER });
    await expect(pull.pullSubs({ assignment: "asX", out: tmp() })).rejects.toThrow(/not owned/);
  });
});

describe("grade-publish + undo", () => {
  // 40/50 = 16 of 20 items done would give 50, so these publish 40 as the teacher's change.
  const g = (id, over = {}) => ({ submissionId: id, score: 40, done: 16, total: 20, parts: [{ part: "Part I", done: 16, total: 20 }], overrideReason: "teacher lean", recount: { done: 16, total: 20 }, feedback: "Good work, clear steps. Item 17 is blank.", confidence: 0.9, ...over });

  // A pulled folder: grades.json plus the flags.json that subs-pull writes.
  const folder = async (grades, { ids = grades.map((x) => x.submissionId), flags = [] } = {}) => {
    const dir = tmp();
    const versions = {};
    for (const i of ids) {
      const s = (await db.collection("submissions").doc(i).get()).data();
      if (s) versions[i] = { submittedAt: s.submittedAt || null, returnCount: Number(s.returnCount) || 0 };
    }
    writeFileSync(join(dir, "flags.json"), JSON.stringify({ assignmentId: "as1", documentsRead: 1, photos: Object.fromEntries(ids.map((i) => [i, 1])), versions, flags }));
    writeFileSync(join(dir, "grades.json"), JSON.stringify(grades));
    return { dir, gradesFile: join(dir, "grades.json") };
  };
  const run = (gradesFile, opts = {}) => publish.publishGrades({ assignment: "as1", gradesFile, ...opts });
  // Dry run, then the real publish, as the skill does it.
  const publishAll = async (grades, opts) => {
    const { gradesFile } = await folder(grades, opts);
    await run(gradesFile, { dryRun: true });
    return run(gradesFile);
  };
  const statusOf = async (id) => (await db.collection("submissions").doc(id).get()).data().status;
  const audits = (dir) => readdirSync(dir).filter((f) => f.startsWith("audit-"));

  it("publishes the site shape, bumps the marker, writes an audit line", async () => {
    await sub("s1");
    const r = await publishAll([g("s1")]);
    expect(r.published).toHaveLength(1);
    const s = (await db.collection("submissions").doc("s1").get()).data();
    expect(s.status).toBe("published");
    expect(s.finalGrade).toEqual({ score: 40, feedback: "Good work, clear steps. Item 17 is blank." });
    expect(typeof s.publishedAt).toBe("number");
    expect(typeof (await db.collection("enrollments").doc("en1").get()).data().subsVersion).toBe("number");
    const lines = readFileSync(r.auditFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0].previous.status).toBe("pending");
    expect(lines[0].new.finalGrade.score).toBe(40);
  });

  it("skips non-pending, low confidence, skipReason, blank feedback; errors on out-of-range and NaN", async () => {
    await sub("pub", { status: "published" });
    for (const id of ["low", "sr", "bf", "hi", "nan"]) await sub(id);
    await sub("ret", { returnCount: 2 });
    const r = await publishAll([
      g("pub"), g("low", { confidence: 0.3 }), g("sr", { skipReason: "private link" }), g("bf", { feedback: "  " }),
      g("hi", { score: 51 }), g("nan", { score: NaN }), g("ret", { score: 35 }),
    ]);
    expect(r.published).toHaveLength(0);
    expect(r.skipped.map((x) => x.submissionId).sort()).toEqual(["bf", "low", "pub", "sr"]);
    expect(r.errors.map((x) => x.submissionId).sort()).toEqual(["hi", "nan", "ret"]);
    for (const id of ["low", "sr", "bf", "hi", "nan", "ret"]) {
      expect((await db.collection("submissions").doc(id).get()).data().status).toBe("pending");
    }
  });

  it("refuses another owner's submission", async () => {
    await sub("o", { ownerEmail: OTHER });
    const r = await publishAll([g("o")]);
    expect(r.errors).toHaveLength(1);
    expect((await db.collection("submissions").doc("o").get()).data().status).toBe("pending");
  });

  it("dry-run writes nothing", async () => {
    await sub("s1");
    const { dir, gradesFile } = await folder([g("s1")]);
    const r = await run(gradesFile, { dryRun: true });
    expect(r.published).toHaveLength(1);
    expect((await db.collection("submissions").doc("s1").get()).data().status).toBe("pending");
    expect(readdirSync(dir).sort()).toEqual(["flags.json", "grades.json", "preview.json"]);
    expect((await db.collection("enrollments").doc("en1").get()).data().subsVersion).toBeUndefined();
  });

  it("undo restores, and skips docs edited since", async () => {
    await sub("s1"); await sub("s2", { studentUID: "stu2" });
    const r = await publishAll([g("s1"), g("s2")]);
    await db.collection("submissions").doc("s2").update({ "finalGrade.score": 45 }); // teacher edit
    const u = await undo.undoRun({ audit: r.auditFile });
    expect(u.restored.map((x) => x.submissionId)).toEqual(["s1"]);
    expect(u.skipped.map((x) => x.submissionId)).toEqual(["s2"]);
    const s1 = (await db.collection("submissions").doc("s1").get()).data();
    expect(s1.status).toBe("pending");
    expect(s1.finalGrade).toBeUndefined();
    expect(s1.publishedAt).toBeUndefined();
    expect((await db.collection("submissions").doc("s2").get()).data().status).toBe("published");
  });

  const ret = (id, over = {}) => ({ submissionId: id, action: "return", reason: "answers only", feedback: "Please write each question with your answer.", confidence: 0.9, ...over });

  it("return: no returnCount penalty, no score, archives an attempt, bumps marker", async () => {
    await sub("r1", { photoPages: ["data:image/webp;base64,AAA"] });
    const r = await publishAll([ret("r1")]);
    expect(r.returned).toHaveLength(1);
    const s = (await db.collection("submissions").doc("r1").get()).data();
    expect(s.status).toBe("returned");
    expect(s.finalGrade).toEqual({ feedback: "Please write each question with your answer." });
    expect(s.returnCount).toBeUndefined();
    expect(typeof s.returnedAt).toBe("number");
    const atts = await db.collection("submissionAttempts").where("submissionId", "==", "r1").get();
    expect(atts.size).toBe(1);
    expect(atts.docs[0].data()).toMatchObject({ score: null, ownerEmail: OWNER, photoPages: ["data:image/webp;base64,AAA"] });
    expect(typeof (await db.collection("enrollments").doc("en1").get()).data().subsVersion).toBe("number");
  });

  it("action skip writes nothing; return dry-run writes nothing; unknown action errors", async () => {
    await sub("k1"); await sub("k2"); await sub("k3");
    const { dir, gradesFile } = await folder([
      { submissionId: "k1", action: "skip", reason: "blurry photo" }, ret("k2"), { submissionId: "k3", action: "zap" },
    ]);
    const r = await run(gradesFile, { dryRun: true });
    expect(r.skipped.map((x) => x.submissionId)).toEqual(["k1"]);
    expect(r.returned.map((x) => x.submissionId)).toEqual(["k2"]);
    expect(r.errors.map((x) => x.submissionId)).toEqual(["k3"]);
    for (const id of ["k1", "k2", "k3"]) expect((await db.collection("submissions").doc(id).get()).data().status).toBe("pending");
    expect((await db.collection("submissionAttempts").get()).size).toBe(0);
    expect(audits(dir)).toHaveLength(0);
  });

  it("undo of a return restores pending and deletes the attempt; skips if student resubmitted", async () => {
    await sub("u1"); await sub("u2", { studentUID: "stu2" });
    const r = await publishAll([ret("u1"), ret("u2")]);
    await db.collection("submissions").doc("u2").update({ status: "pending", submittedAt: Date.now() }); // student resubmitted
    const u = await undo.undoRun({ audit: r.auditFile });
    expect(u.restored.map((x) => x.submissionId)).toEqual(["u1"]);
    expect(u.skipped.map((x) => x.submissionId)).toEqual(["u2"]);
    const s = (await db.collection("submissions").doc("u1").get()).data();
    expect(s.status).toBe("pending");
    expect(s.finalGrade).toBeUndefined();
    expect(s.returnedAt).toBeUndefined();
    expect((await db.collection("submissionAttempts").where("submissionId", "==", "u1").get()).size).toBe(0);
    expect((await db.collection("submissionAttempts").where("submissionId", "==", "u2").get()).size).toBe(1);
  });

  it("refuses a score that does not match the counts, and accepts it with overrideReason", async () => {
    await sub("m1"); await sub("m2", { studentUID: "stu2" });
    const partial = { done: 12, total: 20, parts: [{ part: "Part I", done: 12, total: 20 }], recount: { done: 12, total: 20 }, feedback: "Items 13-20 are blank." };
    const r = await publishAll([g("m1", { ...partial, score: 40, overrideReason: undefined }), g("m2", { ...partial, score: 40, overrideReason: "teacher: neat work" })]);
    expect(r.errors).toEqual([{ submissionId: "m1", reason: expect.stringMatching(/rule gives 30/) }]);
    expect(r.published.map((x) => x.submissionId)).toEqual(["m2"]);
    expect(await statusOf("m1")).toBe("pending");
  });

  it("writes nothing without a preview, after an edit, or when the preview expired", async () => {
    await sub("s1");
    const { dir, gradesFile } = await folder([g("s1")]);
    await expect(run(gradesFile)).rejects.toThrow(/dry run/i);
    await run(gradesFile, { dryRun: true });
    writeFileSync(gradesFile, JSON.stringify([g("s1", { score: 41 })]));
    await expect(run(gradesFile)).rejects.toThrow(/changed/);
    await run(gradesFile, { dryRun: true });
    await expect(run(gradesFile, { now: Date.now() + 25 * 3600 * 1000 })).rejects.toThrow(/24 hours/);
    await expect(run(gradesFile, { minConfidence: 0.2 })).rejects.toThrow(/dry run/i);
    expect(await statusOf("s1")).toBe("pending");
    expect(audits(dir)).toHaveLength(0);
    expect((await db.collection("enrollments").doc("en1").get()).data().subsVersion).toBeUndefined();
    expect((await run(gradesFile)).published).toHaveLength(1);
  });

  it("refuses a flagged entry until flagReviewed, and entries that were never pulled", async () => {
    await sub("f1"); await sub("f2", { studentUID: "stu2" });
    const flags = [{ type: "same-photo-different-students", submissionIds: ["f1", "f2"] }];
    const r = await publishAll([g("f1"), ret("f2", { recount: true }), g("late")], { ids: ["f1", "f2"], flags });
    expect(r.errors.map((x) => x.submissionId).sort()).toEqual(["f1", "f2", "late"]);
    expect(await statusOf("f1")).toBe("pending");
    const ok = await publishAll([g("f1", { flagReviewed: true })], { flags });
    expect(ok.published).toHaveLength(1);
  });

  it("refuses a folder with no flags.json or one pulled for another assignment", async () => {
    await sub("s1");
    const { dir, gradesFile } = await folder([g("s1")]);
    writeFileSync(join(dir, "flags.json"), JSON.stringify({ assignmentId: "as2", photos: {}, flags: [] }));
    await expect(run(gradesFile, { dryRun: true })).rejects.toThrow(/as2/);
    const bare = tmp();
    writeFileSync(join(bare, "grades.json"), JSON.stringify([g("s1")]));
    await expect(run(join(bare, "grades.json"), { dryRun: true })).rejects.toThrow(/subs-pull/);
  });

  it("guards feedback against the student's name from the submission", async () => {
    await sub("s1", { studentName: "Testa Sample" });
    const r = await publishAll([g("s1", { feedback: "Good work Testa, item 17 is blank." })]);
    expect(r.errors[0].reason).toMatch(/name/);
    expect(await statusOf("s1")).toBe("pending");
  });

  it("never writes the private fields to Firestore", async () => {
    await sub("s1"); await sub("s2", { studentUID: "stu2" });
    const secret = { correct: 3, checked: 16, wrongItems: ["ZZ-9"], misconception: "SECRETNOTE", overrideReason: "SECRETWHY", recount: { done: 16, total: 20 }, flagReviewed: true };
    const r = await publishAll([g("s1", secret), ret("s2", { ...secret, recount: true })]);
    expect(r.published).toHaveLength(1);
    expect(r.returned).toHaveLength(1);
    const docs = [...(await db.collection("submissions").get()).docs, ...(await db.collection("submissionAttempts").get()).docs, ...(await db.collection("enrollments").get()).docs];
    const written = JSON.stringify(docs.map((d) => d.data()));
    expect(written).not.toMatch(/SECRET|ZZ-9|correct|checked|wrongItems|misconception|overrideReason|recount|flagReviewed|"done"|"parts"/);
    expect(readFileSync(r.auditFile, "utf8")).not.toMatch(/SECRET|ZZ-9/);
  });

  it("dry run lists entries that need a second look", async () => {
    await sub("s1");
    const { gradesFile } = await folder([g("s1", { confidence: 0.8, recount: undefined })]);
    const r = await run(gradesFile, { dryRun: true });
    expect(r.secondLook).toEqual([{ submissionId: "s1", why: expect.stringMatching(/confidence[\s\S]*override/), recount: "MISSING" }]);
  });

  it("refuses work that changed since it was pulled: dry run, publish and return", async () => {
    const stamp = Timestamp.fromMillis(1000);
    await sub("v1", { submittedAt: stamp }); await sub("v2", { studentUID: "stu2" }); await sub("v3", { studentUID: "stu3" }); await sub("v4", { studentUID: "stu4", submittedAt: stamp });
    const { dir, gradesFile } = await folder([g("v1"), ret("v2"), g("v3"), g("v4")]);
    await run(gradesFile, { dryRun: true });
    await db.collection("submissions").doc("v1").update({ submittedAt: Timestamp.fromMillis(2000) }); // resubmitted
    await db.collection("submissions").doc("v2").update({ submittedAt: 2 });
    await db.collection("submissions").doc("v3").update({ returnCount: 1 });
    const again = await run(gradesFile, { dryRun: true });
    expect(again.errors.map((x) => x.submissionId).sort()).toEqual(["v1", "v2", "v3"]);
    const r = await run(gradesFile);
    expect(r.errors.map((x) => x.reason)).toEqual(Array(3).fill(expect.stringMatching(/changed since it was pulled/)));
    expect(r.published.map((x) => x.submissionId)).toEqual(["v4"]);
    for (const id of ["v1", "v2", "v3"]) expect(await statusOf(id)).toBe("pending");
    expect((await db.collection("submissionAttempts").get()).size).toBe(0);
    expect(readFileSync(r.auditFile, "utf8").trim().split("\n")).toHaveLength(1);
    // a pull that did not record the version is not trusted either
    const file = JSON.parse(readFileSync(join(dir, "flags.json"), "utf8"));
    writeFileSync(join(dir, "flags.json"), JSON.stringify({ ...file, versions: undefined }));
    expect((await run(gradesFile, { dryRun: true })).errors).toHaveLength(3);
  });

  it("real publish needs a recount for everything on the second-look list", async () => {
    await sub("r1"); await sub("r2", { studentUID: "stu2" }); await sub("r3", { studentUID: "stu3" });
    const { gradesFile } = await folder([g("r1", { recount: undefined }), g("r2"), ret("r3")], { flags: [{ type: "student-submitted-twice", submissionIds: ["r3"] }] });
    writeFileSync(gradesFile, JSON.stringify([g("r1", { recount: undefined }), g("r2"), ret("r3", { flagReviewed: true })]));
    const dry = await run(gradesFile, { dryRun: true });
    expect(dry.secondLook.filter((x) => x.recount === "MISSING").map((x) => x.submissionId)).toEqual(["r1", "r3"]);
    const r = await run(gradesFile);
    expect(r.errors.map((x) => x.submissionId)).toEqual(["r1", "r3"]);
    expect(r.published.map((x) => x.submissionId)).toEqual(["r2"]);
    expect(await statusOf("r1")).toBe("pending");
    expect(await statusOf("r3")).toBe("pending");
  });

  it("uses the saved answer key, lists overrides, and refuses rubric without a reason", async () => {
    await sub("k1"); await sub("k2", { studentUID: "stu2" }); await sub("k3", { studentUID: "stu3" });
    keys.saveKey("as1", { parts: [{ part: "Part I", total: 20, items: Array.from({ length: 20 }, (_, i) => ({ label: `I-${i + 1}`, answer: "B" })) }] });
    const rubric = { basis: "rubric", criteria: [{ name: "Content", score: 40, max: 50 }], overrideReason: undefined, recount: { score: 40 }, feedback: "Improve your Content." };
    const { gradesFile } = await folder([g("k1"), g("k2", { parts: [{ part: "Part A", done: 16, total: 20 }] }), g("k3", rubric)]);
    const r = await run(gradesFile, { dryRun: true });
    expect(r.answerKey).toBe(true);
    expect(r.published.map((x) => x.submissionId)).toEqual(["k1"]);
    expect(r.errors.map((x) => x.reason)).toEqual([expect.stringMatching(/answer key/), expect.stringMatching(/overrideReason/)]);
    expect(r.overrides).toContainEqual({ submissionId: "k1", what: "score 40, the rule gives 50", reason: "teacher lean" });
  });

  it("keeps teacherNote private and prints a review row and note for every entry", async () => {
    await sub("t1", { studentName: "Alpha Sample" }); await sub("t2", { studentName: "Bravo Sample", studentUID: "stu2" }); await sub("t3", { studentName: "Charlie Sample", studentUID: "stu3" });
    const dirOf = async (grades) => {
      const made = await folder(grades);
      for (const [i, n] of [["t1", "Alpha Sample"], ["t2", "Bravo Sample"], ["t3", "Charlie Sample"]]) {
        mkdirSync(join(made.dir, i)); writeFileSync(join(made.dir, i, "meta.json"), JSON.stringify({ studentName: n }));
      }
      return made;
    };
    const { gradesFile } = await dirOf([
      g("t1", { teacherNote: "SECRETNOTE one", correct: 15, checked: 16, wrongItems: ["I-3"] }), ret("t2", { teacherNote: "SECRETNOTE two" }),
      { submissionId: "t3", action: "skip", reason: "blank page", teacherNote: "SECRETNOTE three" },
    ]);
    const dry = await run(gradesFile, { dryRun: true });
    expect(dry.notes.map((n) => [n.student, n.note])).toEqual([["Alpha Sample", "SECRETNOTE one"], ["Bravo Sample", "SECRETNOTE two"], ["Charlie Sample", "SECRETNOTE three"]]);
    expect(dry.review).toEqual([
      { student: "Alpha Sample", action: "publish", done: "16/20", score: "40/50", correct: "15/16", wrong: "I-3", text: "Good work, clear steps. Item 17 is blank." },
      { student: "Bravo Sample", action: "return", done: "-", score: "-", correct: "-", wrong: "", text: "Please write each question with your answer." },
      { student: "Charlie Sample", action: "skip", done: "-", score: "-", correct: "-", wrong: "", text: "skip: blank page" },
    ]);
    const r = await run(gradesFile);
    const docs = [...(await db.collection("submissions").get()).docs, ...(await db.collection("submissionAttempts").get()).docs];
    expect(JSON.stringify(docs.map((d) => d.data()))).not.toMatch(/SECRETNOTE|teacherNote/);
    expect(readFileSync(r.auditFile, "utf8")).not.toMatch(/SECRETNOTE/);
  });

  it("validates a flagged skip's if-cleared block, then publishes it after three changes", async () => {
    await sub("f1"); await sub("bad", { studentUID: "stu2" });
    const flags = [{ type: "student-submitted-twice", submissionIds: ["f1", "bad"] }];
    const held = { action: "skip", reason: "ask about the copy flag", recount: { done: 16, total: 20 } };
    const { gradesFile } = await folder([g("f1", held), g("bad", { ...held, score: 45, overrideReason: undefined })], { flags });
    const dry = await run(gradesFile, { dryRun: true });
    expect(dry.errors).toEqual([{ submissionId: "bad", reason: expect.stringMatching(/if cleared.*rule gives 50/i) }]);
    expect(dry.review[0].text).toBe("skip: ask about the copy flag. If cleared: 16/20 done, 40/50");
    expect(dry.secondLook.map((x) => x.recount)).toEqual(["recorded", "recorded"]);
    writeFileSync(gradesFile, JSON.stringify([g("f1", { ...held, action: "publish", flagReviewed: true, feedback: "Item 17 is blank." })]));
    await run(gradesFile, { dryRun: true });
    expect((await run(gradesFile)).published.map((x) => x.submissionId)).toEqual(["f1"]);
  });

  it("says MISSING, not 'not needed', when a flagged skip has numbers but no recount", async () => {
    await sub("f1");
    const { gradesFile } = await folder([g("f1", { action: "skip", reason: "ask", recount: undefined })], { flags: [{ type: "student-submitted-twice", submissionIds: ["f1"] }] });
    const dry = await run(gradesFile, { dryRun: true });
    expect(dry.errors[0].reason).toMatch(/record recount too/);
    expect(dry.secondLook[0].recount).toBe("MISSING");
  });

  it("a skip without numbers never needs a recount", async () => {
    await sub("s1");
    const { gradesFile } = await folder([{ submissionId: "s1", action: "skip", reason: "blank" }], { flags: [{ type: "student-submitted-twice", submissionIds: ["s1"] }] });
    expect((await run(gradesFile, { dryRun: true })).secondLook[0].recount).toBe("not needed");
  });

  it("works without a key and says so", async () => {
    await sub("s1");
    const { gradesFile } = await folder([g("s1")]);
    expect((await run(gradesFile, { dryRun: true })).answerKey).toBe(false);
  });

  it("undo still restores a run recorded in the old audit format", async () => {
    await sub("o1", { status: "published", finalGrade: { score: 40, feedback: "ok" }, publishedAt: 5 });
    const audit = join(tmp(), "audit-old.jsonl");
    writeFileSync(audit, JSON.stringify({ ts: 5, submissionId: "o1", assignmentId: "as1", sectionId: "sec1", studentUID: "stu1", previous: { finalGrade: null, status: "pending", publishedAt: null }, new: { finalGrade: { score: 40, feedback: "ok" }, status: "published", publishedAt: 5 } }) + "\n");
    expect((await undo.undoRun({ audit })).restored).toHaveLength(1);
    expect(await statusOf("o1")).toBe("pending");
  });
});

describe("subs-pull copy check", () => {
  const png = (text) => "data:image/png;base64," + Buffer.from(text).toString("base64");
  const read = (...p) => JSON.parse(readFileSync(join(...p), "utf8"));

  it("flags the same photo across students, a second submission and a reused photo", async () => {
    await sub("c1", { studentUID: "stu1", photoPages: [png("same")] });
    await sub("c2", { studentUID: "stu2", photoPages: [png("same")] });
    await sub("c3", { studentUID: "stu3", photoPages: [png("x"), png("x")] });
    await sub("c4", { studentUID: "stu4", photoPages: [png("y")] });
    await sub("c5", { studentUID: "stu4", photoPages: [png("z")] });
    const out = tmp();
    const r = await pull.pullSubs({ assignment: "as1", out });
    const file = read(out, "flags.json");
    expect(file.flags.map((f) => `${f.type}:${f.submissionIds.join("+")}`).sort()).toEqual([
      "photo-reused-in-submission:c3", "same-photo-different-students:c1+c2", "student-submitted-twice:c4+c5",
    ]);
    expect(file.photos).toEqual({ c1: 1, c2: 1, c3: 2, c4: 1, c5: 1 });
    expect(read(out, "c1", "meta.json").flags).toHaveLength(1);
    expect(read(out, "c1", "meta.json").photoHashes[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(r.documentsRead).toBe(6); // the assignment + 5 pending
  });

  it("compares with earlier pulls for free, and with graded work only with compareGraded", async () => {
    await sub("old", { studentUID: "stu1", photoPages: [png("first")] });
    await sub("graded", { studentUID: "stu2", photoPages: [png("second")], status: "published" });
    await sub("other", { studentUID: "stu5", photoPages: [png("second")], status: "published", assignmentId: "as2" });
    const out = tmp();
    await pull.pullSubs({ assignment: "as1", out });
    await db.collection("submissions").doc("old").update({ status: "published" });
    await sub("new1", { studentUID: "stu3", photoPages: [png("first")] });
    await sub("new2", { studentUID: "stu4", photoPages: [png("second")] });
    const plain = await pull.pullSubs({ assignment: "as1", out });
    expect(plain.documentsRead).toBe(3);
    expect(plain.flags.map((f) => f.submissionIds.join("+"))).toEqual(["new1+old"]);
    const wide = await pull.pullSubs({ assignment: "as1", out, compareGraded: true });
    expect(wide.documentsRead).toBe(5);
    expect(wide.flags.map((f) => f.submissionIds.join("+")).sort()).toEqual(["graded+new2", "new1+old"]);
    expect(readdirSync(out)).not.toContain("graded");
    expect(read(out, "flags.json").comparedGraded).toBe(true);
  });

  it("a new pull cancels the earlier preview", async () => {
    await sub("s1");
    const out = tmp();
    writeFileSync(join(out, "preview.json"), "{}");
    await pull.pullSubs({ assignment: "as1", out });
    expect(readdirSync(out)).not.toContain("preview.json");
  });
});

describe("answer key: post and pull", () => {
  const KEY = { parts: [{ part: "Part I", total: 2, items: [{ label: "I-1", answer: "B" }, { label: "I-2", answer: "a very private sentence of five words" }] }] };
  const keyFile = () => { const f = join(tmp(), "key.json"); writeFileSync(f, JSON.stringify(KEY)); return f; };
  const args = (over = {}) => ({ section: "sec1", title: "Module 2", link: "https://drive.google.com/file/d/MODULE1234567/view", kind: "assignment", points: 50, ...over });
  const posted = async () => (await db.collection("assignments").where("title", "==", "Module 2").get()).size;

  it("needs --answer-key or --no-answer-key, and validates before writing", async () => {
    await expect(post.postMaterial(args())).rejects.toThrow(/--answer-key/);
    await expect(post.postMaterial(args({ answerKey: keyFile(), noAnswerKey: true }))).rejects.toThrow(/--answer-key/);
    const broken = join(tmp(), "bad.json");
    writeFileSync(broken, JSON.stringify({ parts: [{ part: "Part I", total: 3, items: [] }] }));
    for (const dryRun of [true, false]) await expect(post.postMaterial(args({ answerKey: broken, dryRun }))).rejects.toThrow(/Invalid answer key/);
    await expect(post.postMaterial(args({ kind: "material", answerKey: keyFile() }))).rejects.toThrow(/only for/);
    expect(await posted()).toBe(0);
  });

  it("refuses a link to the key file or pasted answers, before writing", async () => {
    keys.recordKeyFile({ id: "KEYFILE1234567", file: "Key.docx" });
    const bad = [
      { link: "https://drive.google.com/open?id=KEYFILE1234567" }, { rubricLink: "https://docs.google.com/document/d/KEYFILE1234567/edit" },
      { uploadLink: "https://drive.google.com/uc?id=KEYFILE1234567" }, { instructions: "a very private sentence of five words" },
    ];
    for (const over of bad) await expect(post.postMaterial(args({ answerKey: keyFile(), ...over }))).rejects.toThrow(/Refusing to post/);
    await expect(post.postMaterial(args({ kind: "material", link: "https://drive.google.com/file/d/KEYFILE1234567/view" }))).rejects.toThrow(/Refusing to post/);
    expect(await posted()).toBe(0);
  });

  it("saves the key under the new doc id and keeps it out of Firestore", async () => {
    const file = keyFile();
    const dry = await post.postMaterial(args({ answerKey: file, dryRun: true }));
    expect(JSON.stringify(dry.payload)).not.toMatch(/private sentence|key\.json|I-1/);
    const r = await post.postMaterial(args({ answerKey: file, instructions: "No answer key needed, send a photo." }));
    expect(r.keyCount).toBe(2);
    expect(keys.loadKey(r.id)).toMatchObject({ assignmentId: r.id, title: "Module 2", parts: KEY.parts });
    expect(typeof keys.loadKey(r.id).savedAt).toBe("number");
    const doc = (await db.collection("assignments").doc(r.id).get()).data();
    expect(JSON.stringify(doc)).not.toMatch(/private sentence|key\.json|answerKey|I-1/);
  });

  it("says the post succeeded when only saving the key failed", async () => {
    const file = keyFile();
    const failure = await post.postMaterial(args({ answerKey: file, saveKeyImpl: () => { throw new Error("disk full"); } })).catch((e) => e.message);
    expect(await posted()).toBe(1);
    const id = (await db.collection("assignments").where("title", "==", "Module 2").get()).docs[0].id;
    expect(failure).toContain("WAS posted");
    expect(failure).toContain("Do NOT post it again");
    expect(failure).toContain(`answer-key.mjs --save "${file}" --assignment ${id}`);
    expect((await db.collection("sections").doc("sec1").get()).data().assignmentVersions[id]).toBeTypeOf("number");
  });

  it("pull reports the key: path and part totals only", async () => {
    await sub("s1", { returnCount: 1 });
    const out = tmp();
    const none = await pull.pullSubs({ assignment: "as1", out });
    expect(none.answerKey).toBeNull();
    keys.saveKey("as1", KEY);
    const r = await pull.pullSubs({ assignment: "as1", out });
    expect(r.answerKey).toEqual({ path: keys.answerKeyPath("as1"), parts: [{ part: "Part I", total: 2 }] });
    const info = readFileSync(join(out, "assignment.json"), "utf8");
    expect(JSON.parse(info).answerKey).toEqual(r.answerKey);
    expect(info).not.toContain("private sentence");
    expect(JSON.parse(readFileSync(join(out, "flags.json"), "utf8")).versions).toEqual({ s1: { submittedAt: 1, returnCount: 1, contentHash: expect.any(String) } });
  });
});

describe("drive-upload", () => {
  const layout = { remote: "gdrive", studentPath: "S/{subject}/G{grade}/Q{quarter}/W{week}", privatePath: "P/{subject}/G{grade}/Q{quarter}/W{week}" };
  const base = { file: "C:/x/Key.docx", subject: "ICT", grade: "11", quarter: "1", week: "2", layout };
  const mk = () => { const calls = []; return { calls, exec: async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: "https://link\n" }; } }; };

  it("answer-key goes to privatePath and never calls rclone link", async () => {
    const m = mk();
    const r = await upload.uploadToDrive({ ...base, kind: "answer-key", exec: m.exec });
    expect(r.link).toBeNull();
    expect(m.calls.some((c) => c[1] === "link")).toBe(false);
    expect(m.calls.find((c) => c[1] === "copy")[3]).toBe("gdrive:P/ICT/G11/Q1/W2");
  });
  it("module goes to studentPath and returns the link", async () => {
    const m = mk();
    const r = await upload.uploadToDrive({ ...base, kind: "module", exec: m.exec });
    expect(r.link).toBe("https://link");
    expect(m.calls.find((c) => c[1] === "copy")[3]).toBe("gdrive:S/ICT/G11/Q1/W2");
    expect(m.calls.some((c) => c[1] === "link")).toBe(true);
  });
  it("rewrites rclone open?id= links to /file/d/<id>/view", async () => {
    const exec = async (cmd, args) => ({ stdout: args[0] === "link" ? "https://drive.google.com/open?id=1AbC_d-9\n" : "" });
    const r = await upload.uploadToDrive({ ...base, kind: "module", exec });
    expect(r.link).toBe("https://drive.google.com/file/d/1AbC_d-9/view");
    expect(upload.normalizeDriveLink("https://drive.google.com/file/d/X/view")).toBe("https://drive.google.com/file/d/X/view");
    expect(upload.normalizeDriveLink("https://link")).toBe("https://link");
  });
  it("dry-run runs nothing; bad kind rejected", async () => {
    const m = mk();
    await upload.uploadToDrive({ ...base, kind: "worksheet", dryRun: true, exec: m.exec });
    expect(m.calls).toHaveLength(0);
    await expect(upload.uploadToDrive({ ...base, kind: "bogus", exec: m.exec })).rejects.toThrow(/kind/);
  });
  it("real drive-layout.json: class folder tree, answer key outside it, unknown class and missing flag rejected", async () => {
    const real = { file: "C:/x/M.docx", term: "2", sy: "2026-2027", class: "Grade 10 - Orchid - CSS", folder: "November 16, 2026", dryRun: true };
    const mod = await upload.uploadToDrive({ ...real, kind: "module" });
    expect(mod.destDir).toBe("gdrive:DepEd-AI-System/Term 2 - 2026-2027/Grade 10 - Orchid - CSS/November 16, 2026");
    const key = await upload.uploadToDrive({ ...real, kind: "answer-key" });
    expect(key.destDir.startsWith("gdrive:DepEd-AI-System/")).toBe(false);
    await expect(upload.uploadToDrive({ ...real, kind: "module", class: "Grade 7 - Nope" })).rejects.toThrow(/--class must be one of/);
    await expect(upload.uploadToDrive({ ...real, kind: "module", folder: undefined })).rejects.toThrow(/--folder is required/);
  });
  it("module .docx also uploads a PDF made by Word, and the link points to the PDF", async () => {
    const m = mk();
    const r = await upload.uploadToDrive({ ...base, file: "C:/x/Module 9.docx", kind: "module", exec: m.exec });
    expect(r.pdf).toBe(true);
    const conv = m.calls.find((c) => c[0] === "powershell");
    expect(conv).toContain("C:/x/Module 9.docx");
    expect(conv.some((a) => /docx-to-pdf\.ps1$/.test(a))).toBe(true);
    const copies = m.calls.filter((c) => c[1] === "copy");
    expect(copies).toHaveLength(2);
    expect(copies[1][2]).toMatch(/Module 9\.pdf$/);
    expect(m.calls.find((c) => c[1] === "link")[2]).toBe("gdrive:S/ICT/G11/Q1/W2/Module 9.pdf");
  });
  it("no PDF for answer keys, --no-pdf, non-docx files, or a dry run", async () => {
    for (const opts of [{ kind: "answer-key" }, { kind: "module", noPdf: true }, { kind: "worksheet", file: "C:/x/W.pdf" }]) {
      const m = mk();
      await upload.uploadToDrive({ ...base, ...opts, exec: m.exec });
      expect(m.calls.some((c) => c[0] === "powershell")).toBe(false);
      expect(m.calls.filter((c) => c[1] === "copy")).toHaveLength(1);
    }
    const m = mk();
    const r = await upload.uploadToDrive({ ...base, kind: "module", dryRun: true, exec: m.exec });
    expect(r.pdf).toBe(true);
    expect(m.calls).toHaveLength(0);
  });
  it("explains a failed Word conversion", async () => {
    const exec = async (cmd) => { if (cmd === "powershell") throw new Error("COM busy"); return { stdout: "" }; };
    await expect(upload.uploadToDrive({ ...base, kind: "module", exec })).rejects.toThrow(/--no-pdf/);
  });
  it("gives a setup hint when rclone is missing", async () => {
    const exec = async () => { const e = new Error("x"); e.code = "ENOENT"; throw e; };
    await expect(upload.uploadToDrive({ ...base, kind: "module", exec })).rejects.toThrow(/rclone not found/);
  });
});

describe("backup (read-only, all teachers)", () => {
  let backup;
  beforeAll(async () => { backup = await import("../../tools/lms-agent/backup.mjs"); });

  const COLS = ["teachers", "subjects", "sections", "assignments", "enrollments", "quizKeys", "classPrivate", "quizItems", "masterLists", "settings", "lessonPlans", "submissions"];
  const now = new Date(2026, 11, 20, 20, 0);
  const seed = async () => {
    for (const [id, email] of [["subj1", OWNER], ["subjX", OTHER]]) {
      await db.collection("teachers").doc(email).set({ addedAt: 1 });
      await db.collection("subjects").doc(id).set({ name: `Subject ${id}`, ownerEmail: email });
    }
    await db.collection("assignments").doc("asX").set({ sectionId: "secX", subjectId: "subjX", title: "Other Act", totalPoints: 10, ownerEmail: OTHER });
    await db.collection("quizKeys").doc("as1").set({ answers: [1], ownerEmail: OWNER });
    await db.collection("masterLists").doc("ml1").set({ name: "List", students: [], ownerEmail: OWNER });
    await db.collection("settings").doc(OWNER).set({ currentTerm: "2", geminiApiKey: "fake-g", nested: { groqApiKey: "fake-q" }, ownerEmail: OWNER });
    await sub("s1", {
      status: "published", finalGrade: { score: 45, feedback: "ok" }, publishedAt: new Date(2026, 11, 1, 12).getTime(),
      photoPages: ["data:image/png;base64,AAAA"], photoData: "data:x", code: "class A {}", codeOutput: "out", quizLog: [1], aiDraft: { s: 1 },
    });
    await sub("sX", { assignmentId: "asX", studentUID: "stuX", studentName: '=Fake, "Two"', ownerEmail: OTHER });
  };
  const snapshot = async () => {
    const out = {};
    for (const c of COLS) for (const d of (await db.collection(c).get()).docs) out[`${c}/${d.id}`] = d.updateTime.toMillis() + "." + d.updateTime.nanoseconds;
    return out;
  };

  it("writes both teachers to grades.csv (BOM) and data.json without heavy or key fields", async () => {
    await seed();
    const dir = tmp();
    const r = await backup.runBackup({ dir, now });
    expect(r.outPath).toBe(join(dir, "2026-12-20"));
    const csv = readFileSync(join(r.outPath, "grades.csv"), "utf8");
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const lines = csv.slice(1).trim().split("\r\n");
    expect(lines[0]).toBe("Teacher email,Subject,Section,Assignment,Student name,Score,Total points,Status,Published date");
    expect(lines).toContain(`${OWNER},Subject subj1,A,Act 1,Stu One,45,50,published,2026-12-01`);
    // formula-looking text is neutralised for Excel; quotes and commas are escaped
    expect(lines).toContain(`${OTHER},Subject subjX,X,Other Act,"'=Fake, ""Two""",,10,pending,`);

    const raw = readFileSync(join(r.outPath, "data.json"), "utf8");
    for (const f of ["photoPages", "photoData", "codeOutput", "\"code\"", "quizLog", "aiDraft", "geminiApiKey", "groqApiKey", "fake-g", "fake-q", "base64"]) expect(raw).not.toContain(f);
    const data = JSON.parse(raw);
    expect(Object.keys(data).sort()).toEqual([...COLS].sort());
    expect(data.submissions.s1.finalGrade.score).toBe(45);
    expect(data.sections.secX.sectionName).toBe("X");
    expect(data.quizKeys.as1.answers).toEqual([1]);
    expect(data.settings[OWNER].currentTerm).toBe("2");
    expect(r.counts).toMatchObject({ teachers: 2, submissions: 2, masterLists: 1 });
    expect(r.reads).toBe(Object.values(r.counts).reduce((a, n) => a + Math.max(n, 1), 0));
  });

  it("adds one row per recorded manual exam score", async () => {
    await seed();
    await db.collection("sections").doc("sec1").update({ manualExams: { summative1: 30, termExam: 50 } });
    await db.collection("enrollments").doc("en1").update({ studentName: "Stu One", manualScores: { summative1: 27.5, termExam: 0 } });
    await db.collection("enrollments").doc("enX").set({ studentUID: "stuX", studentName: "Fake Two", sectionId: "secX", ownerEmail: OTHER, manualScores: { summative2: 8 } });
    const r = await backup.runBackup({ dir: tmp(), now });
    const lines = readFileSync(join(r.outPath, "grades.csv"), "utf8").trim().split("\r\n");
    expect(lines.filter((l) => l.endsWith(",exam,")).sort()).toEqual([
      `${OTHER},Subject subjX,X,Summative 2,Fake Two,8,,exam,`,
      `${OWNER},Subject subj1,A,Summative 1,Stu One,27.5,30,exam,`,
      `${OWNER},Subject subj1,A,Term Exam,Stu One,0,50,exam,`,
    ]);
  });

  it("leaves the earlier files whole when a same-day rerun fails", async () => {
    await seed();
    const dir = tmp();
    const out = join(dir, "2026-12-20");
    mkdirSync(join(out, "data.json.tmp"), { recursive: true }); // makes the second write fail
    writeFileSync(join(out, "grades.csv"), "old csv");
    writeFileSync(join(out, "data.json"), "old json");
    await expect(backup.runBackup({ dir, now })).rejects.toThrow();
    expect(readFileSync(join(out, "grades.csv"), "utf8")).toBe("old csv");
    expect(readFileSync(join(out, "data.json"), "utf8")).toBe("old json");
    expect(readdirSync(out).sort()).toEqual(["data.json", "data.json.tmp", "grades.csv"]);
  });

  it("a same-day rerun replaces both files and leaves no temp files", async () => {
    await seed();
    const dir = tmp();
    await backup.runBackup({ dir, now });
    const r = await backup.runBackup({ dir, now });
    expect(readdirSync(r.outPath).sort()).toEqual(["data.json", "grades.csv"]);
  });

  it("changes no Firestore doc", async () => {
    await seed();
    const before = await snapshot();
    await backup.runBackup({ dir: tmp(), now });
    expect(await snapshot()).toEqual(before);
  });

  it("source has no write calls, FieldValue or assertOwned()", () => {
    const src = readFileSync("tools/lms-agent/backup.mjs", "utf8").replace(/^\s*\/\/.*$/gm, "");
    expect(src).not.toMatch(/\.(set|update|delete|add|create|batch|bulkWriter|recursiveDelete|runTransaction)\s*\(|FieldValue|assertOwned/);
  });

  it("keeps the newest 12 dated folders and ignores everything else", async () => {
    await seed();
    const dir = tmp();
    const old = Array.from({ length: 13 }, (_, i) => `2025-01-${String(i + 1).padStart(2, "0")}`);
    for (const n of [...old, "notes", "2024-01-01-keep"]) mkdirSync(join(dir, n));
    writeFileSync(join(dir, "2024-01-01"), "a file, not a folder");
    await backup.runBackup({ dir, now });
    expect(readdirSync(dir).sort()).toEqual([...old.slice(2), "2026-12-20", "notes", "2024-01-01-keep", "2024-01-01"].sort());
  });

  it("--dry-run prints counts and writes nothing", async () => {
    await seed();
    const dir = tmp();
    const out = execFileSync(process.execPath, ["tools/lms-agent/backup.mjs", "--dry-run"], { env: { ...process.env, LMS_BACKUP_DIR: dir }, encoding: "utf8" });
    expect(out).toMatch(/submissions: 2/);
    expect(out).toMatch(/dry run/i);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("exits non-zero when the backup folder cannot be written", async () => {
    const file = join(tmp(), "not-a-folder");
    writeFileSync(file, "x");
    const r = spawnSync(process.execPath, ["tools/lms-agent/backup.mjs"], { env: { ...process.env, LMS_BACKUP_DIR: file }, encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Backup failed/);
  });
});

describe("precheck-rules: read-only report of data the access rules would treat differently", () => {
  it("counts each kind and names no student", async () => {
    const { checkRules } = await import("../../tools/lms-agent/precheck-rules.mjs");
    await db.collection("enrollments").doc("oldRandom").set({ studentUID: "stu2", sectionId: "sec1", ownerEmail: OWNER, studentName: "Stu Two" });
    await db.collection("enrollments").doc("sec1_stu1").set({ studentUID: "stu1", sectionId: "sec1", ownerEmail: OWNER });
    await db.collection("assignments").doc("odd").set({ sectionId: "secX", ownerEmail: OWNER, dueDate: "Jan 5" });
    await db.collection("assignments").doc("loose").set({ ownerEmail: OWNER });
    await db.collection("joinCodes").doc("CODE1").set({ sectionId: "sec1", ownerEmail: OTHER });
    await sub("as1_stu1");
    await sub("randomSub");
    await sub("noAsg", { assignmentId: null, studentUID: "stu3" });
    await sub("as1_stu9", { studentUID: "stu9" });
    const r = await checkRules(db);
    expect(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.length]))).toEqual({
      randomIdEnrollments: 2, randomIdSubmissions: 1, doubleSubmissions: 1, submissionsWithoutAssignment: 1,
      openWorkWithoutEnrollment: 1, unreadableDueDates: 1, assignmentsWithoutSection: 1,
      assignmentsInAnotherOwnersSection: 1, joinCodesOfAnotherOwner: 1,
    });
    expect(JSON.stringify(r)).not.toContain("Stu ");
  });
});

describe("publish with a journal (the laptop helper)", () => {
  const row = (id, over = {}) => ({ submissionId: id, score: 40, done: 16, total: 20, parts: [{ part: "Part I", done: 16, total: 20 }], overrideReason: "teacher lean", recount: { done: 16, total: 20 }, feedback: "Good work. Item 17 is blank.", confidence: 0.9, ...over });
  const ids = ["j1", "j2", "j3", "j4", "j5"];
  const doc = async (id) => (await db.collection("submissions").doc(id).get()).data();
  async function pulled(list = ids, grades = list.map((id) => row(id)), { flags = [] } = {}) {
    for (const id of list) await sub(id, { code: `work ${id}`, studentUID: `uid-${id}` });
    const dir = tmp();
    await pull.pullSubs({ assignment: "as1", out: dir });
    if (flags.length) {
      const f = JSON.parse(readFileSync(join(dir, "flags.json"), "utf8"));
      writeFileSync(join(dir, "flags.json"), JSON.stringify({ ...f, flags }));
    }
    writeFileSync(join(dir, "grades.json"), JSON.stringify(grades));
    return { dir, gradesFile: join(dir, "grades.json"), journal: join(tmp(), "undo", "x.jsonl") };
  }
  const run = (p, opts = {}) => publish.publishGrades({ assignment: "as1", gradesFile: p.gradesFile, journal: p.journal, ...opts });
  const dryThenReal = async (p, opts = {}) => { await run(p, { ...opts, dryRun: true }); return run(p, opts); };
  const jl = (p) => readFileSync(p.journal, "utf8");

  it("a crash after the record and before the score: nothing published, a retry works and undoes", async () => {
    const p = await pulled(["j1"]);
    await run(p, { dryRun: true });
    const r = await run(p, { at: (name) => { if (name === "recorded") throw new Error("power cut"); } });
    expect(r.published).toHaveLength(0);
    expect((await doc("j1")).status).toBe("pending");
    expect(jl(p).trim().split("\n")).toHaveLength(1);
    expect((await run(p)).published).toHaveLength(1);
    expect(jl(p).trim().split("\n")).toHaveLength(2);
    expect((await undo.undoRun({ audit: p.journal })).restored).toHaveLength(1);
    expect((await doc("j1")).status).toBe("pending");
  });

  it("a crash after row 2 of 5: the retry publishes the rest and one undo restores all 5", async () => {
    const p = await pulled();
    await run(p, { dryRun: true });
    let n = 0;
    await expect(run(p, { at: (name) => { if (name === "row" && ++n === 2) throw new Error("power cut"); } })).rejects.toThrow("power cut");
    const r = await run(p);
    expect([r.published.length, r.already.length, r.errors.length]).toEqual([3, 2, 0]);
    const u = await undo.undoRun({ audit: p.journal });
    expect([u.restored.length, u.skipped.length, u.errors.length]).toEqual([5, 0, 0]);
    for (const id of ids) {
      const s = await doc(id);
      expect(s.status).toBe("pending");
      expect(s).not.toHaveProperty("publishedAt");
      expect(s).not.toHaveProperty("finalGrade");
    }
    const again = await undo.undoRun({ audit: p.journal });
    expect([again.restored.length, again.already.length]).toEqual([0, 5]);
  });

  it("a half-written last line does not break the retry or the undo", async () => {
    const p = await pulled(["j1"]);
    await run(p, { dryRun: true });
    mkdirSync(join(p.journal, ".."), { recursive: true });
    writeFileSync(p.journal, '{"submissionId":"j1","prev');
    expect((await run(p)).published).toHaveLength(1);
    expect((await undo.undoRun({ audit: p.journal })).restored).toHaveLength(1);
  });

  it("undo does not depend on the key order of finalGrade", async () => {
    const p = await pulled(["j1"]);
    await dryThenReal(p);
    const [line] = jl(p).trim().split("\n").map((l) => JSON.parse(l));
    const { score, feedback } = line.new.finalGrade;
    line.new.finalGrade = { feedback, score };
    writeFileSync(p.journal, `${JSON.stringify(line)}\n`);
    expect((await undo.undoRun({ audit: p.journal })).restored).toHaveLength(1);
  });

  it("refuses work changed although submittedAt and returnCount are the same, also an edited row", async () => {
    const p = await pulled(["j1", "j2"]);
    await run(p, { dryRun: true });
    await db.collection("submissions").doc("j1").update({ code: "new work" });
    await db.collection("submissions").doc("j2").update({ demoLink: "new" });
    const ownerEdits = new Map([["j2", { was: { action: "publish", score: 40, feedback: "x" } }]]);
    const dry = await run(p, { dryRun: true, ownerEdits });
    expect(dry.errors.map((e) => e.reason)).toEqual([expect.stringMatching(/changed/), expect.stringMatching(/changed/)]);
    expect((await run(p, { ownerEdits })).published).toHaveLength(0);
    expect((await doc("j2")).status).toBe("pending");
  });

  it("keeps the first check time through repeated dry runs", async () => {
    const p = await pulled(["j1"]);
    const day = 24 * 3600 * 1000;
    await run(p, { dryRun: true, checkedAt: Date.now() - day });
    await expect(run(p, { checkedAt: Date.now() - day })).rejects.toThrow(/24 hours/);
    await run(p, { dryRun: true, checkedAt: Date.now() - day + 60000 });
    expect((await run(p)).published).toHaveLength(1);
  });

  it("accepts the teacher's own changes, within the hard limits", async () => {
    const flags = [{ type: "student-submitted-twice", submissionIds: ["j3"] }];
    const grades = [
      row("j1", { score: 12, overrideReason: undefined }),
      row("j2", { score: 30, done: undefined, total: undefined, parts: undefined, confidence: 0.1, skipReason: undefined, action: "publish" }),
      row("j3"), row("j4", { score: 0, feedback: "" }), row("j5", { score: 51 }),
    ];
    const p = await pulled(ids, grades, { flags });
    const plain = await run(p, { dryRun: true });
    expect(plain.published).toHaveLength(0);
    const ownerEdits = new Map(ids.map((id) => [id, { was: { action: "skip", score: null, feedback: "" } }]));
    const r = await dryThenReal(p, { ownerEdits });
    expect(r.published.map((x) => x.submissionId)).toEqual(["j1", "j2", "j3", "j4"]);
    expect(r.errors.map((x) => x.submissionId)).toEqual(["j5"]);
    expect(r.ownerEdits).toEqual(["j1", "j2", "j3", "j4"]);
    expect(jl(p)).toContain('"ownerEdit"');
    expect((await doc("j4")).finalGrade).toEqual({ score: 0, feedback: "" });
  });

  it("an edited row must still have been pulled, and NaN is refused", async () => {
    const p = await pulled(["j1"], [row("j1", { score: NaN }), row("ghost")]);
    await sub("ghost");
    const ownerEdits = new Map([["j1", { was: {} }], ["ghost", { was: {} }]]);
    const r = await dryThenReal(p, { ownerEdits });
    expect(r.published).toHaveLength(0);
    expect(r.errors).toHaveLength(2);
  });
});
