// A submission's quizServed is written by the student's device, and the rules
// don't cap it: the teacher's review must not take a list longer than the
// quiz's draw as a normal score.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import * as quizLib from "../../js/quiz.js";
import { escAttr } from "../../js/shared.js";

const { scoreQuiz } = quizLib;
const src = readFileSync(new URL("../../js/teacher.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
// A top-level function, from its declaration to the closing brace at column 0.
const lift = (name, deps) => new Function(...Object.keys(deps),
  `${src.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}\\n`))[0]}; return ${name};`)(...Object.values(deps));

const bank = Array.from({ length: 12 }, (_, i) => ({ id: `q${i}`, type: "tf", prompt: `Item ${i}` }));
const key = Object.fromEntries(bank.map((q) => [q.id, true]));
const quiz = (drawCount) => ({ drawCount, questions: bank });

const review = (served, drawCount) => {
  const quizAutoScores = new Map();
  const servedFor = lift("servedFor", { ...quizLib });
  const quizResultHtml = lift("quizResultHtml", {
    servedFor, scoreQuiz, quizAutoScores, escAttr,
    quizTimeLimitSeconds: () => 60, formatDuration: () => "", QUIZ_GRACE_SECONDS: 60,
    describeQuizAnswer: () => "", describeQuizKey: () => "",
  });
  const s = { studentUID: "u", assignmentId: "a", quizServed: served, quizAnswers: key };
  const html = quizResultHtml("s1", s, { quiz: quiz(drawCount) },
    { key, attempts: new Map(), overrides: new Map() });
  return { html, prefill: quizAutoScores.get("s1") };
};

const ids = (n) => bank.slice(0, n).map((q) => q.id);

describe("a submission that lists more items than the quiz draws", () => {
  it("is flagged and does not pre-fill the score", () => {
    const { html, prefill } = review(ids(12), 5);
    expect(html).toContain("12 items, but this quiz gives each student 5");
    expect(prefill).toBeUndefined();
  });

  it("leaves a normal bank draw alone", () => {
    const { html, prefill } = review(ids(5), 5);
    expect(html).not.toContain("gives each student");
    expect(prefill).toBe(5);
  });

  it("leaves a quiz without a bank alone", () => {
    const { html, prefill } = review(ids(12), 0);
    expect(html).not.toContain("gives each student");
    expect(prefill).toBe(12);
  });
});
