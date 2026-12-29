// Sending an approved job, on the Firestore EMULATOR with a made-up sender.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const OWNER = "owner@example.com";
process.env.LMS_OWNER_EMAIL = OWNER;

let db, jobs, Timestamp;
beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run via `npm run test:agent` (emulator required).");
  ({ db } = await import("../../tools/lms-agent/admin.mjs"));
  ({ Timestamp } = await import("firebase-admin/firestore"));
  jobs = await import("../../tools/lms-helper/jobs.mjs");
});

const ID = "AbCdEfGhIjKlMnOpQrSt";
const PREVIEW = { title: "Loops", files: [{ name: "a.pdf", md5: "1" }], points: 50 };
const ref = () => db.collection("agentJobs").doc(ID);
const data = async () => (await ref().get()).data();
let jobsDir, sent;
const approved = (over = {}) => ref().set({
  ownerEmail: OWNER, uid: "u", type: "makeItem", sectionId: "sec1", dayId: "day111", state: "approved", params: {},
  preview: PREVIEW, previewHash: jobs.hashOf(PREVIEW), approvedHash: jobs.hashOf(PREVIEW), approvedAt: Timestamp.now(),
  createdAt: new Date(), updatedAt: new Date(), ...over,
});
// A sender with two steps that skips the ones already saved.
const sender = async (job, { at, save }) => {
  if (job.step !== "files") { sent.push("files"); await save("files", { link: "L" }); }
  at("files");
  sent.push("post");
  at("posted");
  return { result: { postId: job.id } };
};
const run = (over = {}) => jobs.runJob(ref(), { handlers: {}, senders: { makeItem: sender }, jobsDir, runId: "run1", ...over });
const later = () => Date.now() + 26 * 60000;
const crashAt = (name) => (at) => { if (at === name) throw new Error("crash"); };

beforeEach(async () => {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const project = process.env.GCLOUD_PROJECT || "demo-lms-agent";
  await fetch(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" });
  await db.collection("sections").doc("sec1").set({ ownerEmail: OWNER });
  jobsDir = join(mkdtempSync(join(tmpdir(), "lms-helper-")), "jobs");
  sent = [];
});

describe("sending", () => {
  it("gives the same hash whatever the key order", () => {
    expect(jobs.hashOf({ a: 1, b: [{ c: 2, d: 3 }] })).toBe(jobs.hashOf({ b: [{ d: 3, c: 2 }], a: 1 }));
    expect(jobs.hashOf({ a: 1 })).not.toBe(jobs.hashOf({ a: 2 }));
  });

  it("ends done, with the chat message not sent", async () => {
    await approved();
    expect(await run()).toBe("done");
    expect(await data()).toMatchObject({ state: "done", chatSent: false, result: { link: "L", postId: ID } });
    expect((await data()).claim).toBeUndefined();
    expect(await run({ runId: "run2", now: later() })).toBe("skipped");
    expect(sent).toEqual(["files", "post"]);
  });

  it.each([
    ["an approval over 12 hours old", { approvedAt: new Date(Date.now() - 13 * 3600000) }],
    ["a wrong hash", { approvedHash: "other" }],
    ["a preview changed after approval", { preview: { ...PREVIEW, points: 5 } }],
    ["a missing approval time", { approvedAt: null }],
  ])("sends nothing for %s", async (_name, over) => {
    await approved(over);
    await run();
    const job = await data();
    expect([job.state, job.sendStartedAt]).toEqual(["needs", undefined]);
    expect(sent).toEqual([]);
  });

  it("lets a cancel or a send win, never both", async () => {
    await approved();
    const cancel = db.runTransaction(async (tx) => {
      const job = (await tx.get(ref())).data();
      if (job.sendStartedAt) return;
      tx.update(ref(), { state: "cancelled" });
    });
    await Promise.all([cancel, run()]);
    const job = await data();
    if (job.state === "cancelled") expect(sent).toEqual([]);
    else expect(job.state).toBe("done");
  });

  it.each(["claimed", "folder", "files", "posted", "beforeDone"])("finishes once after a crash at %s", async (step) => {
    await approved();
    await expect(run({ at: crashAt(step) })).rejects.toThrow("crash");
    expect((await data()).state).toBe("sending");
    expect(await run({ runId: "run2" })).toBe("skipped");
    expect(await run({ runId: "run2", now: later() })).toBe("done");
    expect(sent.filter((s) => s === "files")).toHaveLength(1);
  });

  it("goes to needs after a send error, and continues after its saved step", async () => {
    await approved();
    const broken = async (job, { save }) => { await save("files", { link: "L" }); throw new Error("secret detail"); };
    expect(await run({ senders: { makeItem: broken } })).toBe("needs");
    const job = await data();
    // Nothing was posted, so it can be cancelled or redone.
    expect([job.state, job.step, job.sendStartedAt, job.reason]).toEqual(["needs", undefined, undefined, jobs.REASONS.sendError]);
    await ref().update({ state: "approved", approvedAt: Timestamp.now() });
    expect(await run({ runId: "run2" })).toBe("done");
    expect(sent).toEqual(["files", "post"]);
  });

  it("stays sent once there is a post, and continues after its saved step", async () => {
    await approved();
    await db.collection("assignments").doc(ID).set({ sectionId: "sec1" });
    const broken = async (job, { save }) => { await save("files", { link: "L" }); throw new Error("x"); };
    await run({ senders: { makeItem: broken } });
    const job = await data();
    expect(job.step).toBe("files");
    expect(job.sendStartedAt).toBeTruthy();
    await ref().update({ state: "approved", approvedAt: Timestamp.now() });
    expect(await run({ runId: "run2" })).toBe("done");
    expect(sent).toEqual(["post"]);
  });

  it("refuses a late finish from an old run", async () => {
    await approved({ state: "sending", claim: { until: Date.now() + 60000, attempt: 1, runId: "new" } });
    expect(await jobs.finishDone(ref(), "old", {})).toBe(false);
    expect((await data()).state).toBe("sending");
  });
});

describe("sending a check", () => {
  const review = () => db.collection("agentReviews").doc(ID);
  const preview = () => ({ checkedAt: Date.now(), checkHash: "h" });
  const check = async (over = {}, rev = 1) => {
    const p = over.preview || preview();
    await approved({ type: "checkAll", preview: p, previewHash: jobs.hashOf(p), approvedHash: jobs.hashOf(p), approvedReviewRev: 1, ...over });
    if (rev) await review().set({ ownerEmail: OWNER, rev, rows: [] });
  };
  const publisher = (published = 1) => async (_job, { at, save }) => {
    await save("publishing");
    at("marked");
    return { result: { published } };
  };
  const go = (over = {}) => run({ senders: { checkAll: publisher() }, ...over });

  it("finishes done, undoable, without chat fields and without the table", async () => {
    await check();
    expect(await go()).toBe("done");
    const job = await data();
    expect(job).toMatchObject({ state: "done", undoable: true, result: { published: 1 } });
    expect(job.chatSent).toBeUndefined();
    expect((await review().get()).exists).toBe(false);
  });

  it("has nothing to undo when nothing was published", async () => {
    await check();
    await go({ senders: { checkAll: publisher(0) } });
    expect((await data()).undoable).toBe(false);
  });

  it.each([
    ["a table changed after approval", {}, 2],
    ["a missing table", {}, 0],
    ["a check over 24 hours old", { preview: { checkedAt: Date.now() - 25 * 3600000, checkHash: "h" } }, 1],
  ])("sends nothing for %s", async (_name, over, rev) => {
    await check(over, rev);
    expect(await go()).toBe("skipped");
    const job = await data();
    expect([job.state, job.sendStartedAt, job.step]).toEqual(["needs", undefined, undefined]);
  });

  it("keeps nothing 'sent' when it stops before the mark, and keeps it after", async () => {
    await check();
    await go({ senders: { checkAll: async () => ({ needs: "noCheck" }) } });
    expect((await data()).sendStartedAt).toBeUndefined();
    await check();
    await go({ senders: { checkAll: async (_j, { save }) => { await save("publishing"); return { needs: "marker" }; } } });
    const job = await data();
    expect([job.state, job.step]).toEqual(["needs", "publishing"]);
    expect(job.sendStartedAt).toBeDefined();
  });

  it("finishes a started publish even when the table is gone and the check is old", async () => {
    const p = { checkedAt: Date.now() - 30 * 3600000, checkHash: "h" };
    await check({ preview: p, state: "sending", step: "publishing", sendStartedAt: Timestamp.now(), claim: { until: 1, attempt: 1, runId: "gone" } }, 0);
    expect(await go({ now: later() })).toBe("done");
  });
});

describe("working on a check or an undo", () => {
  const job = (over) => ref().set({ ownerEmail: OWNER, uid: "u", type: "checkAll", sectionId: "sec1", state: "waiting", params: {}, createdAt: new Date(), updatedAt: new Date(), ...over });
  const review = () => db.collection("agentReviews").doc(ID);

  it("writes the table with 'ready', not before, and a new check drops the old table", async () => {
    await review().set({ rev: 9 });
    await job();
    const handlers = { checkAll: async (_j, { at }) => {
      expect((await review().get()).exists).toBe(false);
      at("counted");
      return { preview: { checkedAt: 1 }, review: { ownerEmail: OWNER, rev: 1, rows: [] } };
    } };
    expect(await run({ handlers })).toBe("ready");
    expect((await data()).previewHash).toBe(jobs.hashOf({ checkedAt: 1 }));
    expect((await review().get()).data().rev).toBe(1);
  });

  it("a late run cannot finish", async () => {
    await job({ state: "working", claim: { until: 1, attempt: 1, runId: "newer" } });
    expect(await jobs.finishReady(ref(), "older", {}, "checkAll", { rev: 1 })).toBe(false);
    expect((await review().get()).exists).toBe(false);
  });

  it("does not run an undo asked for over 12 hours ago", async () => {
    await job({ type: "undoPublish", updatedAt: new Date(Date.now() - 13 * 3600000) });
    expect(await run({ handlers: { undoPublish: async () => ({}) } })).toBe("skipped");
    expect((await data()).state).toBe("needs");
  });

  it("an undo ends done and marks its check", async () => {
    const target = db.collection("agentJobs").doc("B".repeat(20));
    await target.set({ ownerEmail: OWNER, type: "checkAll", state: "done", undoable: true });
    await job({ type: "undoPublish" });
    expect(await run({ handlers: { undoPublish: async () => ({ undone: { restored: 2 }, target: target.id }) } })).toBe("done");
    expect(await data()).toMatchObject({ state: "done", result: { restored: 2 } });
    expect((await target.get()).data()).toMatchObject({ undoable: false, result: { undoneBy: ID } });
  });
});
