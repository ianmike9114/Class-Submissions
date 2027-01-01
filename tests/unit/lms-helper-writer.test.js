// Modules written by the module app's own generator (Groq, Gemini backup).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeWithApp } from "../../tools/lms-helper/app-writer.mjs";
import { makeFiles } from "../../tools/lms-helper/make-item.mjs";
import { loadWriter } from "../../tools/lms-helper/settings.mjs";

const KEYS = { groqApiKeys: ["g1"], geminiApiKey: "m1" };
const DAY = { id: "day111", week: 2, day: 3, topic: "PC parts", competency: "Identify parts" };
const ARGS = { day: DAY, cfg: { subject: "CSS", learningArea: "TLE", gradeLevel: "10" }, plan: { term: 3 }, note: "use local examples" };
const appThat = (generateModule) => ({ module: { generateModule, validateModuleResponse: () => [] }, task: {} });
const folder = (settings) => {
  const dir = mkdtempSync(join(tmpdir(), "writer-"));
  if (settings !== undefined) writeFileSync(join(dir, "helper-settings.json"), JSON.stringify(settings));
  return dir;
};

describe("loadWriter", () => {
  it("is null without keys, so Claude keeps writing", () => {
    expect(loadWriter({ dir: folder() })).toBeNull();
    expect(loadWriter({ dir: folder({ sections: {} }) })).toBeNull();
    expect(loadWriter({ dir: folder({ moduleWriter: { groqApiKeys: ["", "  "], geminiApiKey: "" } }) })).toBeNull();
  });
  it("reads the keys, trimmed", () => {
    const dir = folder({ moduleWriter: { groqApiKeys: [" g1 ", ""], geminiApiKey: " m1 " } });
    expect(loadWriter({ dir })).toEqual(KEYS);
  });
  it("can be switched back to Claude with the keys left in place", () => {
    expect(loadWriter({ dir: folder({ moduleWriter: { use: "claude", ...KEYS } }) })).toBeNull();
  });
});

describe("writeWithApp", () => {
  it("hands the day to the app's generator", async () => {
    let got;
    const reply = await writeWithApp(appThat(async (p) => { got = p; return { data: { a: 1 } }; }), KEYS, ARGS);
    expect(reply).toEqual({ ok: true, data: { a: 1 } });
    expect(got).toMatchObject({ subject: "CSS", learningArea: "TLE", gradeLevel: "10", term: 3, weekNumber: 2, moduleNumber: 2, topic: "PC parts", groqApiKey: "g1", groqApiKeys: ["g1"], geminiApiKey: "m1" });
    expect(got.referenceText).toContain("Identify parts");
    expect(got.referenceText).toContain("use local examples");
  });
  it.each([
    ["429 Rate limit reached", "writerLimit"],
    ["RESOURCE_EXHAUSTED quota PerDay", "writerLimit"],
    ["Your Groq API key was rejected", "writerKey"],
    ["socket hang up", "writerFailed"],
  ])("maps '%s' to %s", async (message, kind) => {
    const reply = await writeWithApp(appThat(async () => { throw new Error(message); }), KEYS, ARGS);
    expect(reply).toEqual({ ok: false, kind });
  });
  it("gives up after the time limit", async () => {
    const reply = await writeWithApp(appThat(() => new Promise(() => {})), KEYS, ARGS, 10);
    expect(reply).toEqual({ ok: false, kind: "writerSlow" });
  });
});

describe("makeFiles with a writer", () => {
  const job = (kind) => ({ dayId: "day111", params: { kind, points: 50, note: "", taskType: "" } });
  const run = () => { throw new Error("Claude must not be called"); };
  const deps = (app) => ({ run, render: async () => {}, app, cfg: { header: {}, subject: "CSS", gradeLevel: "10" }, plan: { term: 3, days: [DAY] }, writer: KEYS });
  const dir = () => mkdtempSync(join(tmpdir(), "item-"));

  it("writes a module with the app and never calls Claude", async () => {
    const made = await makeFiles(job("module"), { dir: dir() }, deps(appThat(async () => { throw new Error("429"); })));
    expect(made).toEqual({ needs: "writerLimit" });
  });
  it("leaves written work with Claude", async () => {
    await expect(makeFiles(job("written"), { dir: dir() }, { ...deps(appThat(async () => ({}))), app: { module: { SYSTEM_INSTRUCTION: "R" }, task: {} } }))
      .rejects.toThrow("Claude must not be called");
  });
});
