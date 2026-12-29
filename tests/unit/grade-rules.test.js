import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { ruleScore, checkEntry, feedbackProblem, secondLook, median } from "../../tools/lms-agent/grade-rules.mjs";

// All names are made up.
const counts = (done, total, over = {}) => ({
  submissionId: "s1", action: "publish", done, total, parts: [{ part: "Part I", done, total }],
  score: ruleScore(done, total, 50), feedback: done * 5 >= total * 4 ? "Complete. All parts answered." : "Part I is not finished, so the score is partial.",
  confidence: 0.9, ...over,
});
const ctx = { cap: 50, totalPoints: 50, studentName: "Testa Sample" };

describe("ruleScore (the completion rule)", () => {
  it("gives the cap at 80% or more, else the share rounded up", () => {
    expect(ruleScore(16, 20, 50)).toBe(50);
    expect(ruleScore(20, 20, 50)).toBe(50);
    expect(ruleScore(15, 20, 50)).toBe(38);
    expect(ruleScore(12, 20, 50)).toBe(30);
    expect(ruleScore(1, 100, 50)).toBe(1);
    expect(ruleScore(7, 10, 30)).toBe(21);
  });
});

describe("checkEntry: counts", () => {
  it("accepts counts that match the rule", () => {
    expect(checkEntry(counts(12, 20), ctx)).toMatchObject({ score: 30, computed: 30 });
    expect(checkEntry(counts(18, 20), ctx)).toMatchObject({ score: 50 });
  });
  it("refuses bad or missing counts", () => {
    for (const e of [
      counts(12, 20, { done: undefined }), counts(12, 20, { total: 0 }), counts(12, 20, { done: 0, parts: [{ part: "Part I", done: 0, total: 20 }] }),
      counts(12, 20, { done: 21 }), counts(12, 20, { done: 11.5 }), counts(12, 20, { parts: [] }), counts(12, 20, { parts: undefined }),
    ]) expect(checkEntry(e, ctx).error).toBeTruthy();
  });
  it("refuses parts that do not add up or are impossible", () => {
    expect(checkEntry(counts(12, 20, { parts: [{ part: "Part I", done: 11, total: 20 }] }), ctx).error).toMatch(/add up/);
    expect(checkEntry(counts(12, 20, { parts: [{ part: "Part I", done: 12, total: 19 }] }), ctx).error).toMatch(/add up/);
    expect(checkEntry(counts(12, 20, { parts: [{ part: "Part I", done: 13, total: 10 }, { part: "Part II", done: -1, total: 10 }] }), ctx).error).toMatch(/part/i);
    expect(checkEntry(counts(12, 20, { parts: [{ done: 12, total: 20 }] }), ctx).error).toMatch(/part/i);
  });
  it("refuses a score that differs from the rule unless overrideReason is given", () => {
    expect(checkEntry(counts(12, 20, { score: 35 }), ctx).error).toMatch(/rule gives 30/);
    expect(checkEntry(counts(12, 20, { score: 35, overrideReason: "  " }), ctx).error).toMatch(/rule gives 30/);
    expect(checkEntry(counts(12, 20, { score: 35, overrideReason: "teacher: neat work" }), ctx)).toMatchObject({ score: 35, computed: 30 });
  });
  it("refuses zero, above cap and non-numbers even with a reason", () => {
    const why = { overrideReason: "teacher said" };
    expect(checkEntry(counts(12, 20, { score: 0, ...why }), ctx).error).toMatch(/outside/);
    expect(checkEntry(counts(12, 20, { score: 51, ...why }), ctx).error).toMatch(/outside/);
    expect(checkEntry(counts(12, 20, { score: NaN, ...why }), ctx).error).toMatch(/finite/);
    expect(checkEntry(counts(12, 20, { score: 0 }), { ...ctx, cap: 0 }).error).toBeTruthy();
  });
  it("skips blank feedback and low confidence", () => {
    expect(checkEntry(counts(12, 20, { feedback: " " }), ctx).skip).toBe("blank feedback");
    expect(checkEntry(counts(12, 20, { confidence: 0.3 }), ctx).skip).toMatch(/below 0.7/);
  });
  it("refuses a flagged entry until the teacher has reviewed it", () => {
    expect(checkEntry(counts(18, 20), { ...ctx, flagged: true }).error).toMatch(/flag/i);
    expect(checkEntry(counts(18, 20, { flagReviewed: "yes" }), { ...ctx, flagged: true }).error).toMatch(/flag/i);
    expect(checkEntry(counts(18, 20, { flagReviewed: true }), { ...ctx, flagged: true }).score).toBe(50);
  });
  it("accepts a recount within one item and refuses a bigger difference", () => {
    expect(checkEntry(counts(15, 20, { recount: { done: 14, total: 20 } }), ctx).score).toBe(38);
    expect(checkEntry(counts(15, 20, { recount: { done: 13, total: 20 } }), ctx).error).toMatch(/recount/i);
    expect(checkEntry(counts(15, 20, { recount: { done: 15, total: 22 } }), ctx).error).toMatch(/recount/i);
    expect(checkEntry(counts(15, 20, { recount: {} }), ctx).error).toMatch(/recount/i);
  });
  it("checks the private correctness numbers without letting them change the score", () => {
    expect(checkEntry(counts(18, 20, { correct: 2, checked: 18, wrongItems: ["I-3"], misconception: "mixes up = and ==" }), ctx).score).toBe(50);
    for (const bad of [{ correct: 3, checked: 2 }, { correct: 1 }, { checked: 21, correct: 1 }, { correct: -1, checked: 2 }, { wrongItems: "I-3" }, { misconception: ["x"] }]) {
      expect(checkEntry(counts(18, 20, bad), ctx).error).toBeTruthy();
    }
  });
});

describe("checkEntry: rubric work", () => {
  const rubric = (scores, over = {}) => ({
    submissionId: "s1", action: "publish", basis: "rubric", confidence: 0.9,
    criteria: [{ name: "Content", score: scores[0], max: 30 }, { name: "Grammar", score: scores[1], max: 20 }],
    score: scores[0] + scores[1], feedback: "Check your grammar in the second paragraph.", ...over,
  });
  it("needs criteria that add up to the score and to totalPoints", () => {
    expect(checkEntry(rubric([25, 15]), ctx).score).toBe(40);
    expect(checkEntry(rubric([25, 15], { score: 41 }), ctx).error).toMatch(/criteria/);
    expect(checkEntry(rubric([25, 15]), { ...ctx, totalPoints: 100, cap: 100 }).error).toMatch(/totalPoints|100/);
    expect(checkEntry(rubric([31, 15]), ctx).error).toBeTruthy();
    expect(checkEntry(rubric([25, 15], { criteria: [] }), ctx).error).toBeTruthy();
    expect(checkEntry(rubric([0, 0]), ctx).error).toMatch(/outside/);
  });
  it("still applies the cap", () => {
    expect(checkEntry(rubric([30, 20], { score: 40 }), { ...ctx, cap: 40 }).score).toBe(40);
    expect(checkEntry(rubric([30, 20]), { ...ctx, cap: 40 }).error).toBeTruthy();
  });
  it("refuses an unknown basis", () => {
    expect(checkEntry(rubric([25, 15], { basis: "vibes" }), ctx).error).toMatch(/basis/);
  });
});

describe("feedbackProblem", () => {
  const parts = [{ part: "Part I Matching", done: 10, total: 10 }, { part: "Sequencing", done: 0, total: 5 }];
  const check = (text, over = {}) => feedbackProblem(text, { studentName: "Testa Sample-Uno", partial: false, parts, ...over });
  it("passes plain feedback", () => {
    expect(check("Complete. All parts answered.")).toBeNull();
    expect(check("Your JavaScript answers are complete.")).toBeNull();
  });
  it("refuses talk of AI, scripts or confidence", () => {
    for (const t of ["Checked by AI.", "An A.I. read this.", "The script gave this score.", "Low confidence on page 2.", "Checked automatically.", "Claude checked this."]) {
      expect(check(t)).toMatch(/AI|script|confidence/);
    }
  });
  it("refuses the student's name", () => {
    expect(check("Good work, Testa.")).toMatch(/name/);
    expect(check("sample, please finish.")).toMatch(/name/);
  });
  it("refuses more than 300 characters", () => {
    expect(check("a".repeat(301))).toMatch(/300/);
    expect(check("a".repeat(300))).toBeNull();
  });
  it("wants a partial score to name what is missing", () => {
    const p = { partial: true };
    expect(check("Your work is incomplete, so the score is partial.", p)).toMatch(/missing/);
    expect(check("Part of it is missing.", p)).toMatch(/missing/);
    expect(check("Sequencing is not done yet.", p)).toBeNull();
    for (const t of ["Items 4-5 are blank.", "Part III is blank.", "Please finish page 2.", "Number 7 and #8 are blank."]) expect(check(t, p)).toBeNull();
    // the finished part's label is not "what is missing"
    expect(check("Matching is done but the rest is not.", p)).toMatch(/missing/);
  });
});

describe("secondLook", () => {
  const why = (e, over = {}) => secondLook(e, { cap: 50, flagged: false, photos: 3, medianPhotos: 3, ...over }).join("; ");
  it("is empty for a clear entry", () => {
    expect(why(counts(20, 20))).toBe("");
  });
  it("lists each borderline reason", () => {
    expect(why(counts(14, 20))).toMatch(/70% and 89%/);
    expect(why(counts(179, 200))).toMatch(/70% and 89%/);
    expect(why(counts(18, 20))).toBe("");
    expect(why(counts(13, 20))).toBe("");
    expect(why(counts(20, 20, { confidence: 0.84 }))).toMatch(/confidence/);
    expect(why(counts(5, 20, { score: 20, overrideReason: "lean" }))).toMatch(/override/);
    expect(why(counts(20, 20), { flagged: true })).toMatch(/flag/);
    expect(why(counts(20, 20), { photos: 1 })).toMatch(/fewer photos/);
    expect(why(counts(5, 20), { photos: 1 })).toBe("");
  });
  it("medians only submissions that have photos", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 2, 0])).toBe(3);
    expect(median([])).toBe(0);
  });
});

describe("grades.example.json", () => {
  it("passes the checks it documents", () => {
    const list = JSON.parse(readFileSync("tools/lms-agent/grades.example.json", "utf8"));
    expect(list.length).toBeGreaterThanOrEqual(3);
    for (const e of list.filter((x) => x.action === "publish")) {
      const r = checkEntry(e, { cap: 50, totalPoints: 50, studentName: "Testa Sample" });
      expect(r.error || r.skip || null).toBeNull();
    }
  });
});
