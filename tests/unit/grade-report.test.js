import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeReport } from "../../tools/lms-agent/grade-report.mjs";
import { saveKey, answerKeyPath } from "../../tools/lms-agent/answer-key.mjs";

process.env.LMS_PRIVATE_DIR = mkdtempSync(join(tmpdir(), "lms-private-"));

// All names are made up; some carry HTML on purpose.
const NAMES = { s1: "Alpha <script>alert(1)</script>", s2: "Bravo \"Quoted\" & Co", s3: "Charlie Sample", s4: "Delta <img src=x onerror=alert(1)>" };

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "lms-report-"));
  writeFileSync(join(dir, "assignment.json"), JSON.stringify({ id: "as1", title: "Act <b>1</b>", totalPoints: 50 }));
  writeFileSync(join(dir, "flags.json"), JSON.stringify({
    assignmentId: "as1", documentsRead: 5, photos: { s1: 3, s2: 3, s3: 3, s4: 1 },
    flags: [{ type: "same-photo-different-students", submissionIds: ["s1", "s4"] }],
  }));
  for (const [id, studentName] of Object.entries(NAMES)) {
    mkdirSync(join(dir, id));
    writeFileSync(join(dir, id, "meta.json"), JSON.stringify({ submissionId: id, studentName, cap: 50, totalPoints: 50 }));
  }
  const e = (submissionId, done, score, over) => ({
    submissionId, action: "publish", done, total: 20, parts: [{ part: "Part I", done, total: 20 }], score,
    feedback: score === 50 ? "Complete. All parts answered." : "Items 16-20 are blank.", confidence: 0.9, ...over,
  });
  const grades = [
    e("s1", 20, 50, { correct: 5, checked: 10, wrongItems: ["I-3", "I-4"], misconception: "thinks <div> is a tag & more", flagReviewed: true }),
    e("s2", 15, 38, { correct: 9, checked: 10, wrongItems: ["I-3"] }),
    e("s3", 20, 50, { correct: 10, checked: 10 }),
    { submissionId: "s4", action: "skip", reason: "blurry <i>page</i>" },
  ];
  const file = join(dir, "grades.json");
  writeFileSync(file, JSON.stringify(grades));
  return { dir, file };
}

describe("teacher report", () => {
  const make = (over = {}) => {
    const { dir, file } = folder();
    const out = writeReport({ assignment: "as1", gradesFile: file, ...over });
    return { dir, out, html: readFileSync(out, "utf8") };
  };

  it("writes report.html next to the grades file, with the school header", () => {
    const { dir, out, html } = make();
    expect(out).toBe(join(dir, "report.html"));
    expect(html).toContain("Anonang National High School");
    expect(html).toContain("Anonang, San Fabian, Pangasinan");
    expect(html).toContain("@media print");
  });

  it("escapes every name, title, reason and note, and loads nothing from outside", () => {
    const { html } = make();
    expect(html).not.toMatch(/<script|<img|<b>1|<i>page|<div> is/i);
    expect(html).toContain("Alpha &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("Bravo &quot;Quoted&quot; &amp; Co");
    expect(html).toContain("thinks &lt;div&gt; is a tag &amp; more");
    expect(html).toContain("blurry &lt;i&gt;page&lt;/i&gt;");
    expect(html).not.toMatch(/https?:\/\/|<link|@import|url\(/i);
  });

  it("shows counts, scores, flags, second look, hard items and who may need help", () => {
    const { html } = make();
    expect(html).toContain("15/20");
    expect(html).toContain("38/50");
    expect(html).toContain("9/10");
    expect(html).toContain("same photo");
    expect(html).toMatch(/Second look[\s\S]*Bravo/);
    const hard = html.split("Items most students got wrong")[1].split("Students who may need help")[0];
    expect(hard).toContain("I-3");
    expect(hard).not.toContain("I-4");
    const help = html.split("Students who may need help")[1];
    expect(help).toContain("Alpha");
    expect(help).not.toContain("Bravo");
    expect(help).not.toContain("Charlie");
  });

  it("lists entries that will not be published", () => {
    const { dir, file } = folder();
    writeFileSync(file, JSON.stringify([{ submissionId: "s3", action: "publish", score: 50, feedback: "Complete.", confidence: 0.9 }]));
    const html = readFileSync(writeReport({ assignment: "as1", gradesFile: file }), "utf8");
    expect(html.split("Not published")[1]).toContain("done and total");
    expect(readdirSync(dir)).toContain("report.html");
  });

  it("finds out by itself whether a saved answer key was used", () => {
    expect(make().html).toMatch(/No saved answer key/);
    saveKey("as1", { parts: [{ part: "Part I", total: 20, items: Array.from({ length: 20 }, (_, i) => ({ label: `I-${i + 1}`, answer: "B" })) }] });
    const { html } = make();
    expect(html).toMatch(/checked against the module's saved answer key/);
    expect(html).not.toMatch(/No saved answer key/);
    rmSync(answerKeyPath("as1"));
  });

  it("lists every override with its reason, and missing recounts", () => {
    const { file } = folder();
    writeFileSync(file, JSON.stringify([{ submissionId: "s3", action: "publish", done: 10, total: 20, parts: [{ part: "Part I", done: 10, total: 20 }], score: 30, overrideReason: "teacher <b>lean</b>", feedback: "Items 11-20 are blank.", confidence: 0.9 }]));
    const html = readFileSync(writeReport({ assignment: "as1", gradesFile: file }), "utf8");
    const section = html.split(">Overrides<")[1].split("<h2>")[0];
    expect(section).toContain("Charlie Sample");
    expect(section).toContain("score 30, the rule gives 25");
    expect(section).toContain("teacher &lt;b&gt;lean&lt;/b&gt;");
    expect(html).toContain("recount missing");
  });

  it("refuses the wrong assignment folder and a folder elsewhere in the repo", () => {
    const { file } = folder();
    expect(() => writeReport({ assignment: "as2", gradesFile: file })).toThrow(/as1/);
    expect(() => writeReport({ assignment: "as1", gradesFile: "tests/grades.json" })).toThrow(/tools\/lms-agent\/out/);
  });

  it("reads local files only", () => {
    const src = readFileSync("tools/lms-agent/grade-report.mjs", "utf8");
    expect(src).not.toMatch(/admin\.mjs|firebase|fetch\(/);
  });
});
