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
