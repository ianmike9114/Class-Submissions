import { describe, it, expect, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateKey, keyFromContent, saveKey, loadKey, answerKeyPath, driveFileId, postLeak, keyFileIds } from "../../tools/lms-agent/answer-key.mjs";
import { uploadToDrive } from "../../tools/lms-agent/drive-upload.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "lms-key-"));
beforeEach(() => { process.env.LMS_PRIVATE_DIR = tmp(); });

const KEY = {
  parts: [
    { part: "Part I", total: 4, items: [
      { label: "I-1", answer: "B", accept: ["Check the power cord and wall outlet"] },
      { label: "I-2", answer: "True" },
      { label: "I-3", answer: "RAM" },
      { label: "I-4", answer: "C" },
    ] },
    { part: "Part II", total: 1, items: [{ label: "II-1", open: true }] },
  ],
};
const bad = (change) => { const k = structuredClone(KEY); change(k); return k; };

// Made-up content in the offline-module shape.
const CONTENT = {
  worksheet: {
    activities: [
      { title: "Choose", type: "mcq", items: [{ question: "q", choices: ["one", "two words here"], correctIndex: 1 }] },
      { title: "Match", type: "matching", columnA: ["a", "b"], columnB: ["beta", "alpha"], correctPairs: [1, 0] },
      { title: "Truth", type: "trueFalse", items: [{ statement: "s", answer: false }] },
      { title: "Order", type: "sequencing", steps: ["x", "y", "z"], correctOrder: [2, 0, 1] },
    ],
    summativeEvaluation: { activities: [
      { title: "Name it", type: "identification", items: [{ prompt: "p", answer: "Power supply (PSU)" }] },
      { title: "Sort", type: "classification", categories: ["Safe", "Unsafe"], items: [{ label: "l", categoryIndex: 1 }] },
      { title: "Explain", type: "essay", items: [{ prompt: "why" }], rubric: [] },
      { title: "Spot", type: "errorSpotting", items: [{ text: "t", error: "e", correction: "unplug the unit before opening it" }] },
    ] },
  },
};

describe("validateKey", () => {
  it("accepts a good key, open items without an answer included", () => {
    expect(validateKey(KEY)).toBe(KEY);
  });
  it("refuses wrong counts, repeated labels, missing answers and empty keys", () => {
    for (const k of [
      bad((k) => { k.parts[0].total = 5; }), bad((k) => { k.parts[1].items[0].label = "I-1"; }),
      bad((k) => { delete k.parts[0].items[2].answer; }), bad((k) => { k.parts[0].items[2].answer = " "; }),
      bad((k) => { k.parts = []; }), bad((k) => { k.parts[0].part = ""; }), bad((k) => { k.parts[1].part = "Part I"; }),
      bad((k) => { k.parts[0].items[0].accept = "x"; }), null, [],
    ]) expect(() => validateKey(k)).toThrow(/answer key/i);
  });
});

describe("keyFromContent", () => {
  const key = keyFromContent(CONTENT);
  const items = key.parts.flatMap((p) => p.items);
  const byLabel = Object.fromEntries(items.map((i) => [i.label, i]));
  it("makes one part per activity of Part I and Part II, and validates", () => {
    expect(key.parts.map((p) => p.total)).toEqual([1, 2, 1, 3, 1, 1, 1, 1]);
    expect(key.parts[1].part).toBe("Part I - II. Match");
    expect(validateKey(key)).toBe(key);
  });
  it("takes each answer from the field the printed key uses", () => {
    expect(byLabel["I-I-1"]).toMatchObject({ answer: "B", accept: ["two words here"] });
    expect([byLabel["I-II-1"].answer, byLabel["I-II-2"].answer]).toEqual(["B", "A"]);
    expect(byLabel["I-III-1"].answer).toBe("False");
    // sequencing: the position of step A, B, C
    expect(["I-IV-1", "I-IV-2", "I-IV-3"].map((l) => byLabel[l].answer)).toEqual(["2", "3", "1"]);
    expect(byLabel["II-I-1"].accept).toContain("Power supply");
    expect(byLabel["II-II-1"]).toMatchObject({ answer: "B", accept: ["Unsafe"] });
    expect(byLabel["II-III-1"].open).toBe(true);
    expect(byLabel["II-IV-1"]).toMatchObject({ open: true, answer: "unplug the unit before opening it" });
  });
  it("refuses an activity type it cannot read", () => {
    expect(() => keyFromContent({ worksheet: { activities: [{ title: "?", type: "puzzle", items: [] }] } })).toThrow(/puzzle/);
  });
});

describe("private storage", () => {
  it("saves with the id, title and time, and loads it back", () => {
    saveKey("as_1-x", KEY, { title: "Demo", now: 5 });
    expect(loadKey("as_1-x")).toMatchObject({ assignmentId: "as_1-x", title: "Demo", savedAt: 5, parts: KEY.parts });
    expect(loadKey("nothing")).toBeNull();
  });
  it("refuses ids that could leave the folder", () => {
    for (const id of ["../x", "a/b", "a\\b", "..", "", undefined]) expect(() => answerKeyPath(id)).toThrow(/assignment id/);
  });
  it("fails closed on a damaged key file", () => {
    saveKey("as1", KEY);
    writeFileSync(answerKeyPath("as1"), "{");
    expect(() => loadKey("as1")).toThrow(/as1/);
  });
  it("is ignored by git and excluded from Vercel uploads, like the pulled photos", () => {
    for (const p of ["tools/lms-agent/private/answer-keys/x.json", "tools/lms-agent/out/x/photo-1.jpg"]) {
      expect(execFileSync("git", ["check-ignore", p], { encoding: "utf8" }).trim()).toBe(p);
    }
    const vercel = readFileSync(".vercelignore", "utf8").split(/\r?\n/);
    expect(vercel).toEqual(expect.arrayContaining(["tools/lms-agent/private/", "tools/lms-agent/out/"]));
  });
});

describe("drive-upload records the key file id", () => {
  const layout = { remote: "gdrive", studentPath: "S", privatePath: "P" };
  const go = (lsjson) => {
    const calls = [];
    const exec = async (cmd, args) => { calls.push(args); if (args[0] !== "lsjson") return { stdout: "" }; return lsjson(); };
    return uploadToDrive({ file: "C:/x/Key.docx", kind: "answer-key", layout, exec }).then((r) => ({ r, calls }));
  };
  it("reads the id with lsjson, never rclone link", async () => {
    const { r, calls } = await go(() => ({ stdout: JSON.stringify([{ Name: "Key.docx", ID: "FILEID1234567" }]) }));
    expect(calls.map((c) => c[0])).toEqual(["version", "copy", "lsjson"]);
    expect(r.warning).toBeUndefined();
    expect(keyFileIds()).toEqual(["FILEID1234567"]);
  });
  it("still uploads but warns loudly when the lookup fails", async () => {
    for (const fail of [() => { throw new Error("offline"); }, () => ({ stdout: "[]" })]) {
      const { r } = await go(fail);
      expect(r.warning).toMatch(/WARNING/);
      expect(r.destDir).toBe("gdrive:P");
    }
    expect(keyFileIds()).toEqual([]);
  });
});

describe("postLeak", () => {
  const key = bad((k) => { k.parts[1].items[0] = { label: "II-1", answer: "unplug the unit before you open the case" }; });
  const leak = (over) => postLeak({ link: "https://drive.google.com/file/d/MODULE123456/view", title: "Module 2", ...over }, key, ["KEYFILE1234567"]);

  it("finds the key file in any link form", () => {
    for (const url of [
      "https://drive.google.com/file/d/KEYFILE1234567/view", "https://drive.google.com/open?id=KEYFILE1234567",
      "https://drive.google.com/uc?export=download&id=KEYFILE1234567", "https://docs.google.com/document/d/KEYFILE1234567/edit",
    ]) {
      expect(driveFileId(url)).toBe("KEYFILE1234567");
      for (const field of ["link", "rubricLink", "uploadLink"]) expect(leak({ [field]: url })).toMatch(/answer key file/);
      expect(leak({ instructions: `See ${url}` })).toMatch(/answer key file/);
    }
  });
  it("lets normal text through", () => {
    for (const over of [
      {}, { instructions: "No answer key needed, just send a photo." }, { title: "Module 3: RAM", lesson: "RAM" },
      { instructions: "1. Read the module. 2. Answer Part I. 3. Submit a photo." },
      { instructions: "Answer items 1-5 and 6-10. Version 1.1, 1.2, 1.3 only." },
      { instructions: "Write True or False. Choose A, B, C or D." },
    ]) expect(leak(over)).toBeNull();
  });
  it("refuses pasted answers", () => {
    for (const instructions of [
      "1. B 2. True 3. RAM", "1) B, 2) True, 3) C", "Answers: B, C, A", "The correct answer is B.", "Answer key: see below",
      "Remember: unplug the unit before you open the case!",
    ]) expect(leak({ instructions })).toMatch(/key/);
  });
  it("still checks links without a key", () => {
    expect(postLeak({ link: "https://drive.google.com/open?id=KEYFILE1234567", instructions: "1. B 2. C 3. A" }, null, ["KEYFILE1234567"])).toMatch(/answer key file/);
    expect(postLeak({ instructions: "1. B 2. C 3. A" }, null, [])).toBeNull();
  });
});

describe("answer-key.example.json", () => {
  it("is a valid key", () => {
    expect(() => validateKey(JSON.parse(readFileSync("tools/lms-agent/answer-key.example.json", "utf8")))).not.toThrow();
  });
});
