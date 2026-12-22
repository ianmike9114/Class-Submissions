// Text typed by one person and shown on another person's screen must stay text.
// js/student.js and js/teacher.js import Firebase from a CDN, so the render
// functions are lifted out of the source and run with stubbed helpers.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { esc, escAttr } from "../../js/shared.js";
import { penaltyNote } from "../../js/grading.js";

const src = (f) => readFileSync(new URL(`../../js/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
// A top-level function, from its declaration to the closing brace at column 0.
function lift(file, name, deps) {
  const m = src(file).match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`));
  return new Function(...Object.keys(deps), `${m[0]}; return ${name};`)(...Object.values(deps));
}
const EVIL = `use <div> and <img src=x onerror=alert(1)>`;

describe("teacher feedback on the student page", () => {
  it("renderResult shows markup in feedback as text", () => {
    const renderResult = lift("student.js", "renderResult", { penaltyNote, esc });
    const html = renderResult({ finalGrade: { score: 5, feedback: EVIL } }, { totalPoints: 10 });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;div&gt;");
  });

  it("never interpolates feedback unescaped", () => {
    expect(src("student.js")).not.toMatch(/\$\{s\.finalGrade\??\.feedback( \|\| "")?\}/);
  });
});

describe("roster name picker", () => {
  it("keeps a name with quotes whole in the option value", async () => {
    const boxes = { "join-name-picker": { innerHTML: "" }, "join-name-confirm": { addEventListener() {} } };
    const renderNamePicker = lift("student.js", "renderNamePicker", {
      pendingJoin: { section: { roster: [{ name: `Cruz, Juan "Jun"` }] } },
      el: (id) => boxes[id], esc,
    });
    await renderNamePicker();
    expect(boxes["join-name-picker"].innerHTML).toContain(`value="Cruz, Juan &quot;Jun&quot;"`);
  });
});

describe("quiz log written by a student", () => {
  it("cannot put markup on the teacher's review screen", () => {
    const quizResultHtml = lift("teacher.js", "quizResultHtml", {
      servedFor: () => [], quizTimeLimitSeconds: () => 60, formatDuration: () => "", escAttr,
      scoreQuiz: () => ({ score: 0, total: 0, perItem: {} }), quizAutoScores: new Map(),
      QUIZ_GRACE_SECONDS: 60, describeQuizAnswer: () => "", describeQuizKey: () => "",
    });
    const quizLog = { breachSubmitted: true, breaches: EVIL };
    for (const key of ["leftCount", "fullscreenExits", "splitScreen", "screenshotKeys", "pasteBlocked", "resumes"]) {
      quizLog[key] = ["3"];
    }
    const html = quizResultHtml("s1", { quizLog, studentUID: "u" }, { quiz: {} }, { key: null, attempts: new Map() });
    expect(html).not.toContain("<img");
    expect(html).toContain("Auto-submitted after 3 breaches");
  });
});

describe("student-chosen name in the teacher's bell", () => {
  it("shows a join request name as text", () => {
    const box = { innerHTML: "", querySelectorAll: () => [] };
    const renderNotifDropdown = lift("teacher.js", "renderNotifDropdown", {
      lastNotifications: {
        submissions: [], leaves: [], redos: [],
        joins: [{ subjectId: "s", sectionId: "c", subjectName: "ICT", sectionName: "A", students: [{ studentName: EVIL, status: "pending" }] }],
      },
      el: () => box, escAttr, displayStudentName: (n) => n || "",
    });
    renderNotifDropdown();
    expect(box.innerHTML).not.toContain("<img");
    expect(box.innerHTML).toContain("&lt;img");
  });
});

// firestore.rules lets a student pick a submission's id, so the id itself is
// student-written text: it must be escaped wherever it is put into markup.
describe("submission ids", () => {
  const markup = (code, name) => code.split("\n").filter((l) => new RegExp(`="[^"]*\\$\\{${name}\\}`).test(l) && !/querySelector|\bel\(/.test(l));
  const body = (file, name) => src(file).match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`))[0];

  it("are escaped in the teacher's submission list and review form", () => {
    expect(markup(body("teacher.js", "loadSubmissions"), "d\\.id")).toEqual([]);
    expect(markup(body("teacher.js", "quizResultHtml"), "submissionId")).toEqual([]);
    expect(markup(body("teacher.js", "openReview"), "submissionId")).toEqual([]);
    expect(markup(src("teacher.js"), "submissionId")).toEqual([]);
  });

  it("are escaped on the student page, which teachers open with View as", () => {
    expect(markup(src("student.js"), "subDoc\\.id")).toEqual([]);
    expect(markup(src("student.js"), "prefill\\.id")).toEqual([]);
  });

  it("cannot break out of the quiz result box", () => {
    const quizResultHtml = lift("teacher.js", "quizResultHtml", {
      servedFor: () => [], quizTimeLimitSeconds: () => 60, formatDuration: () => "", escAttr,
      scoreQuiz: () => ({ score: 0, total: 0, perItem: {} }), quizAutoScores: new Map(),
      QUIZ_GRACE_SECONDS: 60, describeQuizAnswer: () => "", describeQuizKey: () => "",
    });
    const html = quizResultHtml(`x"><img src=x onerror=alert(1)>`, { studentUID: "u" }, { quiz: {} },
      { key: {}, attempts: new Map(), overrides: new Map() });
    expect(html).not.toContain("<img");
  });
});

describe("Edit name on a submission", () => {
  it("puts the student-written name into the box as text", () => {
    expect(src("teacher.js")).not.toMatch(/value="\$\{current\}"/);
  });
});
