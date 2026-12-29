// The planner's posting path on the Firestore EMULATOR: a fixed post id and the wider leak check.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

const OWNER = "owner@example.com";
process.env.LMS_OWNER_EMAIL = OWNER;
process.env.LMS_PRIVATE_DIR = mkdtempSync(join(tmpdir(), "lms-private-"));

let db, post, keys;
beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Run via `npm run test:agent` (emulator required).");
  ({ db } = await import("../../tools/lms-agent/admin.mjs"));
  ({ postMaterial: post } = await import("../../tools/lms-agent/post-material.mjs"));
  keys = await import("../../tools/lms-agent/answer-key.mjs");
});

const ID = "AbCdEfGhIjKlMnOpQrSt";
const KEY = { parts: [{ part: "Part I - I. Parts", total: 1, items: [{ label: "I-I-1", answer: "the central processing unit of a computer" }] }] };
let keyFile, saved;
const args = (over = {}) => ({
  section: "sec1", title: "Loops", link: "https://drive.google.com/file/d/abc/view", lesson: "Week 1 Day 1",
  kind: "assignment", points: 50, answerKey: keyFile, id: ID, saveKeyImpl: (id) => saved.push(id), ...over,
});
const posts = async () => (await db.collection("assignments").get()).docs;

beforeEach(async () => {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const project = process.env.GCLOUD_PROJECT || "demo-lms-agent";
  await fetch(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" });
  await db.collection("sections").doc("sec1").set({ ownerEmail: OWNER, subjectId: "sub1", topics: [] });
  await db.collection("sections").doc("sec2").set({ ownerEmail: OWNER, subjectId: "sub1" });
  await db.collection("sections").doc("legacy").set({ subjectId: "sub1" });
  keyFile = join(process.env.LMS_PRIVATE_DIR, "key.json");
  writeFileSync(keyFile, JSON.stringify(KEY));
  saved = [];
});

describe("a post with a fixed id", () => {
  it("is made once, and the second run still saves the key and topic", async () => {
    expect(await post(args())).toMatchObject({ id: ID });
    await db.collection("sections").doc("sec1").update({ topics: [] });
    expect(await post(args({ title: "Changed" }))).toMatchObject({ id: ID, existed: true });
    const docs = await posts();
    expect(docs.map((d) => [d.id, d.data().title])).toEqual([[ID, "Loops"]]);
    expect(saved).toEqual([ID, ID]);
    expect((await db.collection("sections").doc("sec1").get()).data().topics).toEqual(["Week 1 Day 1"]);
  });

  it("is refused when another section already used the id", async () => {
    await post(args());
    await expect(post(args({ section: "sec2" }))).rejects.toThrow("already used");
    expect((await posts()).map((d) => d.data().sectionId)).toEqual(["sec1"]);
  });

  it("works for the owner's class that has no ownerEmail", async () => {
    expect(await post(args({ section: "legacy" }))).toMatchObject({ id: ID });
  });
});

describe("the wider leak check", () => {
  const answer = "Remember: the central processing unit of a computer.";
  it("refuses an answer in any extra text", () => {
    expect(keys.postLeak({ title: "Loops", texts: ["Rubric", answer] }, KEY)).toMatch("answer from the key");
    expect(keys.postLeak({ title: "Loops", texts: ["Rubric"] }, KEY)).toBeNull();
  });
  it("refuses a key file among extra links", () => {
    expect(keys.postLeak({ links: ["https://drive.google.com/file/d/KEYID/view"] }, KEY, ["KEYID"])).toMatch("answer key file");
    expect(keys.postLeak({ texts: ["see KEYID"] }, KEY, ["KEYID"])).toMatch("answer key file");
  });
});
