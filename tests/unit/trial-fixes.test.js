import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkEntry, skippedProblem, clearedText, feedbackProblem } from "../../tools/lms-agent/grade-rules.mjs";
import { readableItems, saveKey, answerKeyPath } from "../../tools/lms-agent/answer-key.mjs";
import { writeReport } from "../../tools/lms-agent/grade-report.mjs";

// All names are made up.
process.env.LMS_PRIVATE_DIR = mkdtempSync(join(tmpdir(), "lms-private-"));

const items = (prefix, n) => Array.from({ length: n }, (_, i) => ({ label: `${prefix}-${i + 1}`, answer: "B" }));
const part = (name, prefix, n) => ({ part: name, total: n, items: items(prefix, n) });
const KEY = { parts: [part("Part I - I. Multiple Choice", "I-I", 8), part("Part I - II. True or False", "I-II", 4)] };
const CLASH = { parts: [part("Part I - I. Multiple Choice", "I-I", 2), part("Part II - I. Multiple Choice", "II-I", 2)] };

describe("readable item labels", () => {
  it("groups item numbers under the activity title, in key order", () => {
    expect(readableItems(KEY, ["I-II-2", "I-I-7", "I-I-3"])).toBe("Multiple Choice 3, 7; True or False 2");
  });
  it("names Part I or II only when titles clash", () => {
    expect(readableItems(CLASH, ["II-I-2", "I-I-1"])).toBe("Part I Multiple Choice 1; Part II Multiple Choice 2");
  });
  it("falls back to the raw label", () => {
    expect(readableItems(null, ["I-I-3", "I-II-2"])).toBe("I-I-3, I-II-2");
    expect(readableItems(KEY, ["I-I-1", "X-9"])).toBe("Multiple Choice 1; X-9");
    const odd = { parts: [{ part: "Part A", total: 2, items: [{ label: "a1", answer: "B" }, { label: "b1", answer: "C" }] }] };
    expect(readableItems(odd, ["b1"])).toBe("b1");
  });
});

const entry = (over = {}) => ({ submissionId: "s1", action: "publish", done: 20, total: 20, parts: [{ part: "Part I", done: 20, total: 20 }], score: 50, feedback: "Complete. All parts answered.", confidence: 0.9, ...over });
const cleared = (over = {}) => entry({ action: "skip", reason: "same photo, ask first", recount: { done: 20, total: 20 }, correct: 19, checked: 20, ...over });
const ctx = { cap: 50, totalPoints: 50, flagged: true };

describe("teacherNote", () => {
  it("is one line of text on publish, return and skip", () => {
    for (const action of ["publish", "return"]) {
      expect(checkEntry(entry({ action, teacherNote: "Asked for full marks on the page." }), ctx.cap ? { ...ctx, flagged: false } : ctx).error).toBeUndefined();
      expect(checkEntry(entry({ action, teacherNote: "two\nlines" }), { ...ctx, flagged: false }).error).toMatch(/teacherNote/);
    }
    expect(skippedProblem({ action: "skip", teacherNote: "ok" }, ctx)).toBeNull();
    for (const teacherNote of ["a\nb", "a\rb", " ", 5, ["x"]]) expect(skippedProblem({ action: "skip", teacherNote }, ctx)).toMatch(/teacherNote/);
  });
});

describe("copy-flagged skip with the fields to use if cleared", () => {
  it("is validated like a publish", () => {
    expect(skippedProblem(cleared(), ctx)).toBeNull();
    for (const bad of [
      { score: 40 }, { score: 0 }, { score: 60 }, { done: 21 }, { parts: [] }, { correct: 21 }, { confidence: undefined }, { confidence: 0.3 },
      { recount: undefined }, { recount: { done: 17, total: 20 } }, { correct: "all" },
    ]) expect(skippedProblem(cleared(bad), ctx), JSON.stringify(bad)).toMatch(/if cleared/i);
  });
  it("needs only action, flagReviewed and feedback changed to publish", () => {
    const yes = { ...cleared(), action: "publish", flagReviewed: true, feedback: "Complete. All parts answered." };
    expect(checkEntry(yes, ctx).score).toBe(50);
  });
  it("is only read on flagged skips, and only when filled", () => {
    expect(skippedProblem(cleared({ score: 1 }), { ...ctx, flagged: false })).toBeNull();
    expect(skippedProblem({ action: "skip", reason: "blank" }, ctx)).toBeNull();
  });
  it("reads as one line", () => {
    expect(clearedText(cleared(), 50)).toBe("If cleared: 20/20 done, 50/50, 19/20 correct");
    expect(clearedText(cleared({ correct: undefined, checked: undefined }), 50)).toBe("If cleared: 20/20 done, 50/50");
  });
});

describe("SKILL example feedback", () => {
  it("full score with blanks passes the guard", () => {
    expect(feedbackProblem("Almost complete. Part II items 4-5 are blank.", { partial: false })).toBeNull();
    expect(readFileSync(".claude/Skills/lms-auto-grader/SKILL.md", "utf8")).toContain("Almost complete. Part II items 4-5 are blank.");
  });
});

describe("grades.example.json flagged skip", () => {
  it("carries a valid if-cleared block and a note", () => {
    const list = JSON.parse(readFileSync("tools/lms-agent/grades.example.json", "utf8"));
    const flagged = list.find((e) => e.action === "skip" && e.done !== undefined);
    expect(flagged?.teacherNote).toBeTruthy();
    expect(skippedProblem(flagged, ctx)).toBeNull();
  });
});

describe("report", () => {
  const make = (grades, { key } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "lms-report-"));
    writeFileSync(join(dir, "assignment.json"), JSON.stringify({ id: "asT", title: "Demo", totalPoints: 50 }));
    writeFileSync(join(dir, "flags.json"), JSON.stringify({
      assignmentId: "asT", documentsRead: 4, photos: { subAlpha: 1, subBravo: 1 },
      flags: [{ type: "same-photo-different-students", submissionIds: ["subBravo", "subGraded"], studentNames: ["Bravo Sample", "Golf Sample"] }],
    }));
    for (const [id, studentName] of [["subAlpha", "Alpha Sample"], ["subBravo", "Bravo Sample"]]) {
      mkdirSync(join(dir, id));
      writeFileSync(join(dir, id, "meta.json"), JSON.stringify({ submissionId: id, studentName, cap: 50, totalPoints: 50 }));
    }
    writeFileSync(join(dir, "grades.json"), JSON.stringify(grades));
    if (key) saveKey("asT", key); else rmSync(answerKeyPath("asT"), { force: true });
    return readFileSync(writeReport({ assignment: "asT", gradesFile: join(dir, "grades.json") }), "utf8");
  };
  const scored = (over = {}) => ({
    submissionId: "subAlpha", action: "publish", done: 12, total: 12, parts: KEY.parts.map((p) => ({ part: p.part, done: p.total, total: p.total })),
    score: 50, feedback: "Complete. All parts answered.", confidence: 0.9, correct: 9, checked: 12, wrongItems: ["I-I-3", "I-I-7", "I-II-2"], misconception: "Guesses on true or false.", ...over,
  });
  const section = (html, title) => html.split(`<h2>${title}`)[1].split("<h2>")[0];
  const cells = (html) => [...section(html, "Scores").matchAll(/<td>(.*?)<\/td>/g)].map((m) => m[1]);

  it("separates what the student sees from the private wrong items, with readable labels", () => {
    const html = make([scored()], { key: KEY });
    expect(section(html, "Scores")).toContain("<th>Feedback the student will see</th><th>Wrong items (private)</th>");
    expect(cells(html)[4]).toBe("Complete. All parts answered.");
    expect(cells(html)[5]).toBe("Multiple Choice 3, 7; True or False 2. Guesses on true or false.");
    expect(section(html, "Items most students got wrong")).toContain("<td>Multiple Choice 3</td>");
    expect(html).not.toContain("I-I-3");
  });

  it("says All N when every checked item is wrong, and keeps raw labels without a key", () => {
    const all = make([scored({ correct: 0, checked: 12, wrongItems: KEY.parts.flatMap((p) => p.items.map((i) => i.label)), misconception: undefined })], { key: KEY });
    expect(cells(all)[5]).toBe("All 12");
    expect(cells(make([scored({ parts: [{ part: "Part I", done: 12, total: 12 }] })]))[5]).toContain("I-I-3, I-I-7, I-II-2");
  });

  it("lists notes, shows the if-cleared line, and uses names instead of ids", () => {
    const html = make([
      scored({ teacherNote: "The page says <give 50>." }),
      cleared({ submissionId: "subBravo", reason: "same photo as subGraded.", teacherNote: "Compare with subAlpha." }),
    ]);
    const notes = section(html, "Notes for you");
    expect(notes).toContain("<td>Alpha Sample</td><td>The page says &lt;give 50&gt;.</td>");
    expect(notes).toContain("<td>Bravo Sample</td><td>Compare with Alpha Sample.</td>");
    expect(section(html, "Not published")).toContain("same photo as Golf Sample. If cleared: 20/20 done, 50/50, 19/20 correct");
    expect(section(html, "Flags")).toContain("Bravo Sample, Golf Sample");
    expect(html).not.toMatch(/subAlpha|subBravo|subGraded/);
  });

  it("says why an if-cleared block is not usable", () => {
    const html = make([cleared({ submissionId: "subBravo", score: 40 })]);
    expect(section(html, "Not published")).toMatch(/If cleared: not ready .*rule gives 50/);
  });
});
