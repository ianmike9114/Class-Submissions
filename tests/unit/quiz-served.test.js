import { describe, it, expect } from "vitest";
import { recordedQuestions, scoreQuiz } from "../../js/quiz.js";

const bank = [
  { id: "q1", type: "tf" },
  { id: "q2", type: "tf" },
  { id: "q3", type: "tf" },
];

describe("recordedQuestions", () => {
  it("keeps the recorded order", () => {
    expect(recordedQuestions(bank, ["q3", "q1"]).map((q) => q.id)).toEqual(["q3", "q1"]);
  });
  it("counts a repeated id once", () => {
    const served = recordedQuestions(bank, ["q1", "q1", "q1", "q2"]);
    expect(scoreQuiz(served, { q1: true, q2: true }, { q1: true, q2: false }))
      .toMatchObject({ score: 1, total: 2 });
  });
  it("drops ids that are no longer in the quiz", () => {
    expect(recordedQuestions(bank, ["gone", "q2"]).map((q) => q.id)).toEqual(["q2"]);
  });
});
