// Create then Send on the Firestore EMULATOR, with a made-up Claude, app and Drive.
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const OWNER = "owner@example.com";
process.env.LMS_OWNER_EMAIL = OWNER;
process.env.LMS_PRIVATE_DIR = mkdtempSync(join(tmpdir(), "lms-private-"));

let db, jobs, items, keys, Timestamp;
beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run via `npm run test:agent` (emulator required).");
  ({ db } = await import("../../tools/lms-agent/admin.mjs"));
  ({ Timestamp } = await import("firebase-admin/firestore"));
  jobs = await import("../../tools/lms-helper/jobs.mjs");
  items = await import("../../tools/lms-helper/item-job.mjs");
  keys = await import("../../tools/lms-agent/answer-key.mjs");
});

const ID = "AbCdEfGhIjKlMnOpQrSt";
const SECRET = "zebrafinch";
const WORKSHEET = {
  worksheet: {
    activities: [{ title: "Name", type: "identification", directions: "Write.", items: [{ prompt: "Name the bird.", answer: SECRET }] }],
    summativeEvaluation: { activities: [{ title: "TF", type: "trueFalse", directions: "Mark.", items: [{ statement: "Sky is green.", answer: false }] }] },
  },
};
const CFG = { header: {}, classFolder: "Grade 10 - Orchid - CSS", subject: "CSS", learningArea: "CSS", gradeLevel: "10", chatName: "CSS chat", chatUrl: "https://www.messenger.com/t/1" };
const APP = { module: { SYSTEM_INSTRUCTION: "R", validateModuleResponse: () => [] }, task: { validatePerformanceTask: () => [] } };
const ref = () => db.collection("agentJobs").doc(ID);
const data = async () => (await ref().get()).data();

// A stand-in Drive: remote path to {id, md5}. Every call is recorded.
let drive, calls, jobsDir, rendered;
const exec = async (cmd, args) => {
  calls.push(args.join(" "));
  const [verb, a, b] = args;
  if (verb === "copy") drive.set(`${b}/${basename(a)}`, { id: `id${drive.size}`, md5: createHash("md5").update(readFileSync(a)).digest("hex") });
  if (verb === "copyto") drive.set(b, { ...drive.get(a), id: `id${drive.size}` });
  if (verb === "lsjson") {
    const file = drive.get(args[2]);
    return { stdout: JSON.stringify(file ? [{ ID: file.id, Hashes: { md5: file.md5 } }] : []) };
  }
  if (verb === "link") return { stdout: `https://drive.google.com/open?id=${drive.get(a).id}\n` };
  return { stdout: "" };
};
const docx = (text) => {
  const name = Buffer.from("word/document.xml");
  const body = Buffer.from(`<w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(body.length, 24); central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(30 + name.length + body.length, 16);
  return Buffer.concat([local, name, body, central, name, end]);
};
const use = () => ({
  exec, app: APP, settings: () => CFG,
  run: async () => ({ ok: true, data: structuredClone(WORKSHEET) }),
  render: async (_app, input, dir) => {
    rendered = input;
    writeFileSync(join(dir, "learner.docx"), docx(JSON.stringify(input.learner).replaceAll('"', " ")));
    writeFileSync(join(dir, "key.docx"), docx(SECRET));
  },
  convert: async (file) => { const pdf = file.replace(/docx$/, "pdf"); copyFileSync(file, pdf); return pdf; },
});
const run = (over = {}, extra = {}) => jobs.runJob(ref(), {
  handlers: { makeItem: items.makeItem(use()) }, senders: { makeItem: items.sendItem({ ...use(), ...extra }) }, jobsDir, runId: "run1", ...over,
});
const approve = async () => {
  const job = await data();
  await ref().update({ state: "approved", approvedHash: job.previewHash, approvedAt: Timestamp.now() });
};
const posts = async () => (await db.collection("assignments").get()).docs;
const links = () => calls.filter((c) => c.startsWith("link "));
const later = () => Date.now() + 26 * 60000;

beforeEach(async () => {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const project = process.env.GCLOUD_PROJECT || "demo-lms-agent";
  await fetch(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" });
  await db.collection("sections").doc("sec1").set({ ownerEmail: OWNER, subjectId: "sub1", sectionName: "Orchid", topics: [] });
  await db.collection("lessonPlans").doc("sec1").set({
    ownerEmail: OWNER, sectionId: "sec1", term: 2, schoolYear: "2026-2027",
    days: [{ id: "day111", week: 1, day: 3, topic: "PC parts", competency: "", date: "2026-11-18" }],
  });
  await ref().set({
    ownerEmail: OWNER, uid: "u", type: "makeItem", sectionId: "sec1", dayId: "day111", state: "waiting",
    params: { kind: "written", taskType: "", points: 50, dueDate: "2026-11-25", note: "" }, createdAt: new Date(), updatedAt: new Date(),
  });
  drive = new Map(); calls = []; jobsDir = join(mkdtempSync(join(tmpdir(), "lms-helper-")), "jobs");
});

describe("create, then send", () => {
  it("previews without sharing, posting or showing an answer", async () => {
    expect(await run()).toBe("ready");
    const job = await data();
    expect(job.preview).toMatchObject({ title: "Written Work 1.3: PC parts", lesson: "Week 1 Day 3", points: 50, chatName: "CSS chat", hasKey: true });
    expect(JSON.stringify(job.preview)).not.toContain(SECRET);
    expect(job.previewHash).toBe(jobs.hashOf(job.preview));
    expect(JSON.stringify(rendered.learner)).not.toContain(SECRET);
    expect(links()).toEqual([]);
    expect(await posts()).toEqual([]);
    expect(keys.loadKey(ID).parts).toHaveLength(2);
  });

  it("asks for no submission on a reading-only module", async () => {
    await ref().update({ "params.kind": "module", "params.points": 0 });
    const full = { ...WORKSHEET, learningCompetency: "c" };
    expect(await run({ handlers: { makeItem: items.makeItem({ ...use(), run: async () => ({ ok: true, data: structuredClone(full) }) }) } })).toBe("ready");
    const { preview } = await data();
    expect(`${preview.instructions} ${preview.message}`).not.toMatch(/submit|answer/i);
  });

  it("gives one post on a double Send, linking only the class PDF", async () => {
    await run();
    await approve();
    expect(await run({ runId: "run2" })).toBe("done");
    await approve(); // a second Send that slipped through
    expect(await run({ runId: "run3" })).toBe("done");
    const docs = await posts();
    expect(docs.map((d) => d.id)).toEqual([ID]);
    expect(docs[0].data()).toMatchObject({ planDay: "day111", lesson: "Week 1 Day 3", totalPoints: 50, dueDate: "2026-11-25" });
    expect(JSON.stringify(docs[0].data())).not.toContain(SECRET);
    expect(links().length).toBeGreaterThan(0);
    for (const call of links()) expect(call).toMatch(/Term 2 - 2026-2027\/Grade 10 - Orchid - CSS\/November 18, 2026\/.*\.pdf$/);
  });

  it.each(["checked", "copied", "files", "posted"])("ends with one post and one class file after a crash at %s", async (step) => {
    await run();
    await approve();
    await expect(run({ runId: "run2", at: (name) => { if (name === step) throw new Error("crash"); } })).rejects.toThrow("crash");
    expect(await run({ runId: "run3", now: later() })).toBe("done");
    expect((await posts()).map((d) => d.id)).toEqual([ID]);
    expect([...drive.keys()].filter((k) => k.includes("Orchid"))).toHaveLength(1);
    expect(keys.loadKey(ID)).toBeTruthy();
  });

  it("sends nothing when the private file changed after the preview", async () => {
    await run();
    await approve();
    for (const [path, file] of drive) if (path.endsWith("learner.pdf")) drive.set(path, { ...file, md5: "changed" });
    expect(await run({ runId: "run2" })).toBe("needs");
    expect((await data()).reason).toBe(jobs.REASONS.drive);
    expect((await data()).sendStartedAt).toBeUndefined(); // ian can still cancel
    expect(links()).toEqual([]);
    expect(await posts()).toEqual([]);
  });

  it("shares nothing when the day was deleted", async () => {
    await run();
    await approve();
    await db.collection("lessonPlans").doc("sec1").update({ days: [] });
    expect(await run({ runId: "run2" })).toBe("needs");
    expect(links()).toEqual([]);
    expect(await posts()).toEqual([]);
  });

  it("stops plainly without rclone", async () => {
    const missing = async () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); };
    expect(await run({ handlers: { makeItem: items.makeItem({ ...use(), exec: missing }) } })).toBe("needs");
    expect((await data()).reason).toBe(jobs.REASONS.noRclone);
  });
});
