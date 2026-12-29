// The laptop helper against the Firestore EMULATOR, with a made-up Claude.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { takeLock } from "../../tools/lms-helper/lock.mjs";

const OWNER = "owner@example.com";
const OTHER = "other@example.com";
process.env.LMS_OWNER_EMAIL = OWNER;

let db, jobs, helper, splitBow;
beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run via `npm run test:agent` (emulator required).");
  ({ db } = await import("../../tools/lms-agent/admin.mjs"));
  jobs = await import("../../tools/lms-helper/jobs.mjs");
  helper = await import("../../tools/lms-helper/helper.mjs");
  ({ splitBow } = await import("../../tools/lms-helper/split-bow.mjs"));
});

const ID = "AbCdEfGhIjKlMnOpQrSt";
const TEXT = "| Week | Topic | Days |\n| 1 | Secretword loops and arrays | 2 |";
const ANSWER = { weeks: [{ week: 1, days: [{ day: 1, topic: "Secretword loops", competency: "", unread: false }, { day: 2, topic: "arrays", competency: "", unread: false }] }] };
const ref = (id = ID) => db.collection("agentJobs").doc(id);
const data = async (id = ID) => (await ref(id).get()).data();
const seedJob = (over = {}, id = ID) => ref(id).set({
  ownerEmail: OWNER, uid: "u", type: "splitBow", sectionId: "sec1", state: "waiting",
  params: { text: TEXT, fileName: "sample.docx" }, createdAt: new Date(), updatedAt: new Date(), ...over,
});
let jobsDir, asked;
const fakeClaude = (reply = { ok: true, data: ANSWER }) => async () => { asked++; return typeof reply === "function" ? reply(asked) : reply; };
const run = (over = {}, id = ID) => jobs.runJob(ref(id), { handlers: { splitBow: splitBow(fakeClaude()) }, jobsDir, runId: "run1", ...over });
const later = () => Date.now() + 26 * 60000;
const crashAt = (name) => (at) => { if (at === name) throw new Error("crash"); };

beforeEach(async () => {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const project = process.env.GCLOUD_PROJECT || "demo-lms-agent";
  await fetch(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" });
  await db.collection("sections").doc("sec1").set({ ownerEmail: OWNER, sectionName: "A" });
  await db.collection("sections").doc("legacy").set({ sectionName: "Old" });
  await db.collection("sections").doc("secX").set({ ownerEmail: OTHER, sectionName: "X" });
  jobsDir = join(mkdtempSync(join(tmpdir(), "lms-helper-")), "jobs");
  asked = 0;
});

describe("running a job", () => {
  it("ends ready with the rows, and removes its folder", async () => {
    await seedJob();
    expect(await run()).toBe("ready");
    const job = await data();
    expect(job.state).toBe("ready");
    expect(job.preview.rows.map((r) => r.topic)).toEqual(["Secretword loops", "arrays"]);
    expect([job.claim, job.previewHash]).toEqual([undefined, undefined]);
    expect(readdirSync(jobsDir)).toEqual([]);
  });

  it.each(["claimed", "folder", "answered", "checked", "beforeReady"])("finishes once after a crash at %s", async (step) => {
    await seedJob();
    await expect(run({ at: crashAt(step) })).rejects.toThrow("crash");
    expect((await data()).state).toBe("working");
    expect(await run({ runId: "run2" })).toBe("skipped"); // the claim is still live
    expect(await run({ runId: "run2", now: later() })).toBe("ready");
    expect((await data()).preview.rows).toHaveLength(2);
    expect(await run({ runId: "run3", now: later() + 3600000 })).toBe("skipped");
    if (["answered", "checked", "beforeReady"].includes(step)) expect(asked).toBe(1);
  });

  it("changes nothing on restart after a crash at afterReady", async () => {
    await seedJob();
    await expect(run({ at: crashAt("afterReady") })).rejects.toThrow("crash");
    const before = await data();
    expect(before.state).toBe("ready");
    expect(await run({ runId: "run2", now: later() })).toBe("skipped");
    expect(await data()).toEqual(before);
  });

  it("gives up after two crashes", async () => {
    await seedJob();
    await expect(run({ at: crashAt("folder") })).rejects.toThrow();
    await expect(run({ at: crashAt("folder"), now: later() })).rejects.toThrow();
    expect(await run({ now: later() + 3600000 })).toBe("skipped");
    expect(await data()).toMatchObject({ state: "needs", reason: "The laptop stopped twice during this job." });
  });

  it("starts clean when tried again", async () => {
    await seedJob({ state: "waiting", reason: "old", preview: { rows: [] }, previewHash: "h" });
    mkdirSync(join(jobsDir, ID), { recursive: true });
    writeFileSync(join(jobsDir, ID, "answer.json"), "{}");
    expect(await run()).toBe("ready");
    expect(asked).toBe(1);
    const job = await data();
    expect([job.reason, job.previewHash]).toEqual([undefined, undefined]);
  });

  it.each([
    ["limit", { ok: false, kind: "limit" }, "Claude limit reached. Try again later.", 1],
    ["time-out", { ok: false, kind: "timeout" }, "Claude took too long. Try again.", 1],
    ["two bad answers", { ok: false, kind: "bad" }, "Claude's answer could not be used. Try again.", 2],
    ["two splits that do not match", { ok: true, data: { weeks: [{ week: 9, days: [] }] } }, "The day split did not match the file. Try again.", 2],
  ])("stops at needs on %s", async (_, reply, reason, calls) => {
    await seedJob();
    expect(await run({ handlers: { splitBow: splitBow(fakeClaude(reply)) } })).toBe("needs");
    expect(await data()).toMatchObject({ state: "needs", reason });
    expect(asked).toBe(calls);
  });

  it("accepts a good second answer after a bad one", async () => {
    await seedJob();
    const reply = (n) => (n === 1 ? { ok: false, kind: "bad" } : { ok: true, data: ANSWER });
    expect(await run({ handlers: { splitBow: splitBow(fakeClaude(reply)) } })).toBe("ready");
  });

  it("says so for a listed type it cannot do yet", async () => {
    await seedJob({ type: "checkAll", params: {} });
    expect(await run()).toBe("needs");
    expect((await data()).reason).toBe("This helper cannot do that yet.");
  });

  it("never writes to another teacher's job or an unlisted type", async () => {
    for (const over of [{ ownerEmail: OTHER }, { type: "shell" }, { state: "cancelled" }, { state: "ready" }]) {
      await seedJob(over);
      const before = await data();
      expect(await run()).toBe("skipped");
      expect(await data()).toEqual(before);
    }
    expect(asked).toBe(0);
  });

  it("refuses another teacher's section, and takes a section with no owner", async () => {
    await seedJob({ sectionId: "secX" });
    expect(await run()).toBe("skipped");
    expect(await data()).toMatchObject({ state: "needs", reason: "That class was not found." });
    await seedJob({ sectionId: "legacy" });
    expect(await run()).toBe("ready");
    expect(asked).toBe(1);
  });

  it("refuses a late finish from an old run", async () => {
    await seedJob();
    await jobs.claimJob(ref(), { runId: "old" });
    await jobs.claimJob(ref(), { runId: "new", now: later() });
    expect(await jobs.finishReady(ref(), "old", { rows: [] })).toBe(false);
    expect(await jobs.finishNeeds(ref(), "old", "error")).toBe(false);
    expect(await jobs.renewClaim(ref(), "old")).toBe(false);
    expect(await jobs.finishReady(ref(), "new", { rows: [] })).toBe(true);
  });

  it("lets exactly one of a cancel and a claim win", async () => {
    await seedJob();
    const cancel = db.runTransaction(async (tx) => {
      if ((await tx.get(ref())).data().state !== "waiting") return false;
      tx.update(ref(), { state: "cancelled" });
      return true;
    });
    const [cancelled, claimed] = await Promise.all([cancel, jobs.claimJob(ref(), { runId: "a" })]);
    expect([cancelled, !!claimed].filter(Boolean)).toHaveLength(1);
    expect((await data()).state).toBe(cancelled ? "cancelled" : "working");
  });
});

describe("the running helper", () => {
  it("writes its status, takes a new job, and logs no file text", async () => {
    const lines = [];
    const stop = await helper.startHelper({
      jobsDir, handlers: { splitBow: splitBow(fakeClaude()) }, say: (...p) => lines.push(p.join(" ")),
    });
    await seedJob();
    for (let i = 0; i < 100 && (await data()).state !== "ready"; i++) await new Promise((r) => setTimeout(r, 100));
    stop();
    expect((await data()).state).toBe("ready");
    const status = (await db.collection("agentStatus").doc(OWNER).get()).data();
    expect(status.version).toBe(helper.VERSION);
    expect(status.lastSeen.toMillis()).toBeGreaterThan(0);
    expect(lines.join("\n")).toContain(`${ID} splitBow ready`);
    expect(lines.join("\n")).not.toContain("Secretword");
  });
});

describe("folders and the lock", () => {
  it("deletes only old job folders", () => {
    mkdirSync(join(jobsDir, ID), { recursive: true });
    mkdirSync(join(jobsDir, "keep-me"));
    mkdirSync(join(jobsDir, "A".repeat(20)));
    const old = new Date(Date.now() - 49 * 3600000);
    for (const name of [ID, "keep-me"]) utimesSync(join(jobsDir, name), old, old);
    expect(jobs.cleanFolders(jobsDir)).toBe(1);
    expect(readdirSync(jobsDir).sort()).toEqual(["A".repeat(20), "keep-me"]);
  });
  it("refuses a second helper and replaces a dead or silent one", () => {
    const dir = mkdtempSync(join(tmpdir(), "lms-lock-"));
    const release = takeLock(dir, { pid: 1, isAlive: () => true });
    expect(takeLock(dir, { pid: 2, isAlive: () => true })).toBeNull();
    const second = takeLock(dir, { pid: 2, isAlive: () => false });
    expect(second).toBeTypeOf("function");
    const third = takeLock(dir, { pid: 3, isAlive: () => true, now: () => Date.now() + 11 * 60000 });
    expect(third).toBeTypeOf("function");
    third();
    release();
    second();
    expect(existsSync(join(dir, "helper.lock"))).toBe(false);
  });
});

describe("from a Word file to the plan", () => {
  it("keeps every topic of the file", async () => {
    const { readBow } = await import("../../js/bow-reader.js");
    const { mergeRows, emptyPlan } = await import("../../js/lesson-plan.js");
    const { docxFile, table } = await import("../fixtures/make-docx.mjs");
    const { text } = await readBow(docxFile(table([
      ["Week", "Topic", "Days"], ["1", "Imaginary sorting", "1"], ["2", "Imaginary searching", "1"],
    ])));
    const answer = { weeks: ["sorting", "searching"].map((w, i) => (
      { week: i + 1, days: [{ day: 1, topic: `Imaginary ${w}`, competency: "", unread: false }] })) };
    await seedJob({ params: { text, fileName: "sample.docx" } });
    expect(await run({ handlers: { splitBow: splitBow(fakeClaude({ ok: true, data: answer })) } })).toBe("ready");
    const plan = emptyPlan({ ownerEmail: OWNER, sectionId: "sec1" });
    const { days } = mergeRows(plan, (await data()).preview.rows, []).plan;
    expect(days.map((d) => d.topic)).toEqual(["Imaginary sorting", "Imaginary searching"]);
  });
});
