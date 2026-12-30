import { describe, expect, it } from "vitest";
import { applyReview, checkAnswer, checkStructure, scriptFeedback } from "../../tools/lms-helper/check-rules.mjs";
import { claudeArgs } from "../../tools/lms-helper/claude.mjs";

const structure = [{ part: "Part I", total: 10 }, { part: "Part II", total: 4 }];
const answer = (over = {}) => ({ problem: "none", parts: [{ n: 2, done: 4 }, { n: 1, done: 5 }], confidence: 0.9, feedback: "x", triesToInstruct: false, ...over });

describe("check rules", () => {
  it("takes names and totals from the structure only", () => {
    expect(checkAnswer(answer(), structure)).toMatchObject({ done: 9, total: 14, parts: [{ part: "Part I", done: 5, total: 10 }, { part: "Part II", done: 4, total: 4 }] });
  });
  it.each([
    [{ parts: [{ n: 1, done: 5 }] }], [{ parts: [{ n: 1, done: 5 }, { n: 1, done: 4 }] }],
    [{ parts: [{ n: 1, done: 11 }, { n: 2, done: 0 }] }], [{ parts: [{ n: 1, done: -1 }, { n: 2, done: 0 }] }],
    [{ confidence: 2 }], [{ problem: "great" }],
  ])("refuses %j", (over) => expect(checkAnswer(answer(over), structure)).toBeNull());
  it("refuses an empty or unusable part list", () => {
    for (const parts of [[], [{ part: "", total: 3 }], [{ part: "A", total: 0 }]]) expect(checkStructure({ parts })).toBeNull();
  });
  it("names the least finished part", () => {
    expect(scriptFeedback([{ part: "Part I", done: 9, total: 10 }, { part: "Part II", done: 1, total: 4 }])).toBe("Part II is not complete, so the score is partial.");
  });
  it("reads only score, feedback and action from the table", () => {
    const g = { submissionId: "s1", action: "publish", score: 40, done: 8, total: 10, feedback: "a", shown: { action: "publish", score: 40, feedback: "a" } };
    const same = applyReview([g], [{ id: "s1", action: "publish", score: 40, feedback: "a", done: 1, max: 999 }]);
    expect([same.grades[0], same.ownerEdits.size]).toEqual([g, 0]);
    const changed = applyReview([g], [{ id: "s1", action: "publish", score: 41, feedback: "a", done: 1 }]);
    expect(changed.grades[0]).toMatchObject({ score: 41, done: 8 });
    expect(changed.ownerEdits.get("s1")).toEqual({ was: g.shown });
    for (const rows of [[], [{ id: "other", action: "publish" }], [{ id: "s1", action: "publish", locked: true }]]) {
      expect(applyReview([g], rows).grades[0].action).toBe("skip");
    }
  });
  it("gives no tools unless asked", () => {
    expect(claudeArgs({})[claudeArgs({}).indexOf("--tools") + 1]).toBe("");
    expect(claudeArgs({}, "Read")[claudeArgs({}, "Read").indexOf("--tools") + 1]).toBe("Read");
  });
});
