import { describe, it, expect } from "vitest";
import { checkEntry, feedbackProblem, secondLook, recountMissing, overrideOf } from "../../tools/lms-agent/grade-rules.mjs";

// All names are made up.
const KEY = { parts: [
  { part: "Part I", total: 3, items: [{ label: "I-1", answer: "B", accept: ["Check the power cord"] }, { label: "I-2", answer: "True" }, { label: "I-3", answer: "RAM" }] },
  { part: "Part II", total: 2, items: [{ label: "II-1", answer: "problem" }, { label: "II-2", open: true }] },
] };
const entry = (over = {}) => ({
  submissionId: "s1", action: "publish", done: 5, total: 5,
  parts: [{ part: "Part I", done: 3, total: 3 }, { part: "Part II", done: 2, total: 2 }],
  score: 50, feedback: "Complete. All parts answered.", confidence: 0.9, ...over,
});
const ctx = { cap: 50, totalPoints: 50, studentName: "Testa Sample", key: KEY };

describe("checkEntry with an answer key", () => {
  it("needs the key's parts and totals", () => {
    expect(checkEntry(entry(), ctx).score).toBe(50);
    for (const parts of [
      [{ part: "Part I", done: 5, total: 5 }],
      [{ part: "Part I", done: 3, total: 3 }, { part: "Part 2", done: 2, total: 2 }],
      [{ part: "Part I", done: 2, total: 2 }, { part: "Part II", done: 3, total: 3 }],
    ]) expect(checkEntry(entry({ parts }), ctx).error).toMatch(/answer key/);
  });
  it("needs wrongItems from the key and checked without open items", () => {
    expect(checkEntry(entry({ correct: 3, checked: 4, wrongItems: ["I-2"] }), ctx).score).toBe(50);
    expect(checkEntry(entry({ correct: 3, checked: 5 }), ctx).error).toMatch(/open/);
    expect(checkEntry(entry({ wrongItems: ["I-9"] }), ctx).error).toMatch(/I-9/);
    expect(checkEntry(entry({ wrongItems: ["II-2"] }), ctx).error).toMatch(/II-2/);
  });
  it("never lets correctness change the score", () => {
    expect(checkEntry(entry({ correct: 0, checked: 4, wrongItems: ["I-1", "I-2", "I-3", "II-1"] }), ctx).score).toBe(50);
  });
  it("refuses rubric scoring unless overrideReason is given", () => {
    const rubric = entry({ basis: "rubric", criteria: [{ name: "Content", score: 50, max: 50 }] });
    expect(checkEntry(rubric, ctx).error).toMatch(/overrideReason/);
    expect(checkEntry({ ...rubric, overrideReason: "teacher asked" }, ctx).score).toBe(50);
    expect(checkEntry(rubric, { ...ctx, key: null }).score).toBe(50);
  });
  it("describes every override", () => {
    expect(overrideOf(entry(), ctx)).toBeNull();
    expect(overrideOf(entry({ score: 40, overrideReason: "lean" }), ctx)).toEqual({ what: "score 40, the rule gives 50", reason: "lean" });
    expect(overrideOf(entry({ basis: "rubric", overrideReason: "essay" }), ctx).what).toMatch(/rubric.*key/);
  });
});

describe("recount before publishing", () => {
  const why = ["confidence under 0.85"];
  it("is needed only for listed entries that are not skipped", () => {
    expect(recountMissing(entry(), [])).toBeNull();
    expect(recountMissing(entry(), why)).toMatch(/recount/);
    expect(recountMissing(entry({ recount: { done: 5, total: 5 } }), why)).toBeNull();
    expect(recountMissing(entry({ action: "skip" }), why)).toBeNull();
  });
  it("for rubric work is a second score within 10% of totalPoints", () => {
    const rubric = (recount) => entry({ basis: "rubric", overrideReason: "x", criteria: [{ name: "Content", score: 40, max: 50 }], score: 40, feedback: "Improve your Content.", recount });
    expect(checkEntry(rubric({ score: 45 }), ctx).score).toBe(40);
    expect(checkEntry(rubric({ score: 46 }), ctx).error).toMatch(/recount/);
    expect(checkEntry(rubric({ done: 1 }), ctx).error).toMatch(/recount/);
    expect(recountMissing(rubric({ score: 45 }), why)).toBeNull();
  });
  it("for a return is recount: true", () => {
    const back = (recount) => entry({ action: "return", recount });
    expect(recountMissing(back(undefined), why)).toMatch(/recount/);
    expect(recountMissing(back(true), why)).toBeNull();
    expect(checkEntry(back(true), ctx).error).toBeUndefined();
  });
});

describe("feedback gives nothing away", () => {
  const check = (text, over = {}) => feedbackProblem(text, { studentName: "Testa Sample", key: KEY, parts: entry().parts, ...over });
  it("refuses answers", () => {
    for (const t of [
      "The correct answer is B.", "The right answer: True.", "The answer is 'supply'.", "Item 2 should be True.", "Number 3 is RAM.",
      "Fix these: 1. B, 2. True.", "You should check the power cord first.",
    ]) expect(check(t), t).toMatch(/answer/);
    expect(check("The correct answer is in your notes.", { key: null })).toMatch(/answer/);
  });
  it("allows short and common words and part labels", () => {
    for (const t of [
      "Review the RAM lesson.", "There is a problem with page 2. A few items are blank.", "Item 3 is blank.", "Your answer is missing for item 2.",
      "Your answers are complete.", "Items 1-2 of Part II are blank.", "Write True or False neatly.",
    ]) expect(check(t), t).toBeNull();
  });
});

describe("feedback guard: scripts and names", () => {
  const check = (text, studentName = "Testa Sample") => feedbackProblem(text, { studentName, parts: [] });
  it("lets programming feedback talk about scripts", () => {
    for (const t of ["Your Python script has no output.", "The script is missing a loop.", "The program closes automatically.", "Your algorithm skips step 3."]) expect(check(t), t).toBeNull();
    for (const t of ["The grading script gave this score.", "The script could not read page 2.", "Scored by a script.", "Checked by AI.", "Automated checking found this.", "Checked automatically."]) expect(check(t), t).toMatch(/AI|script/);
  });
  it("does not mistake ordinary words for a name", () => {
    expect(check("You may redo page 2.", "May Sample")).toBeNull();
    expect(check("One item is missing.", "Stu One")).toBeNull();
    expect(check("Grace period ends Friday.", "Grace Sample")).toBeNull();
    expect(check("Please mark your answers.", "Mark Sample")).toBeNull();
  });
  it("still catches addressing the student", () => {
    for (const [t, n] of [
      ["Good work, May.", "May Sample"], ["May, finish page 2.", "May Sample"], ["Hi Grace!", "Grace Sample"], ["Nice job Mark.", "Mark Sample"],
      ["Please finish page 2, One.", "Stu One"], ["Grace Sample has missing items.", "Grace Sample"], ["May's page 2 is blank.", "May Sample"],
      ["Please finish it Testa.", "Testa Sample"],
    ]) expect(check(t, n), t).toMatch(/name/);
  });
});

describe("secondLook unchanged for return entries", () => {
  it("lists a return only when flagged", () => {
    expect(secondLook(entry({ action: "return" }), { cap: 50 })).toEqual([]);
  });
});

describe("two-word answers that are ordinary wording", () => {
  const key = { parts: [{ part: "Part I", total: 2, items: [{ label: "I-1", answer: "B", accept: ["Safe Practice"] }, { label: "I-2", answer: "Anti-static wrist strap" }] }] };
  it("may be mentioned, while longer answers may not", () => {
    expect(feedbackProblem("Sort the Safe Practice items again.", { key })).toBeNull();
    expect(feedbackProblem("You need the anti-static wrist strap.", { key })).toMatch(/answer/);
  });
});
