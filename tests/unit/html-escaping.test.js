// Text typed by one person and shown on another person's screen must stay text.
// js/student.js and js/teacher.js import Firebase from a CDN, so the render
// functions are lifted out of the source and run with stubbed helpers.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { parseAst } from "rollup/parseAst";
import { esc, escAttr, isHttpUrl } from "../../js/shared.js";
import { penaltyNote, maxAfterReturns, RETURN_PENALTY } from "../../js/grading.js";
import { toEmbedUrl, toDownloadUrl, embedBlockFor, extractFirstEmbeddableUrl } from "../../js/embed.js";
import { quizCount } from "../../js/private-data.js";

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
      pendingJoin: { names: [`Cruz, Juan "Jun"`] },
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

// ---------- text typed by teachers ----------
const TITLE = `The <table> tag`;
const ATTACK = `<img src=x onerror=alert(1)>`;
const HOSTILE = [TITLE, ATTACK];

const CHILD_KEYS = (n) => Object.values(n).flatMap((v) => (Array.isArray(v) ? v : [v])).filter((v) => v && typeof v.type === "string");
function find(node, test, out = []) {
  if (test(node)) out.push(node);
  CHILD_KEYS(node).forEach((c) => find(c, test, out));
  return out;
}
const parsed = (file) => ({ code: src(file), ast: parseAst(src(file)) });
const fnNode = (ast, name) => find(ast, (n) => n.type === "FunctionDeclaration" && n.id.name === name)[0];
const run = (code, node, scope) =>
  new Function(...Object.keys(scope), `return (${code.slice(node.start, node.end)});`)(...Object.values(scope));
// The templates a function assigns to <target>.innerHTML, in source order.
const templates = (ast, code, fn, target) => find(fnNode(ast, fn), (n) =>
  n.type === "AssignmentExpression" && code.slice(n.left.start, n.left.end) === `${target}.innerHTML`)
  .map((n) => n.right).filter((n) => n.type === "TemplateLiteral");
const constInit = (ast, fn, name) => find(fnNode(ast, fn), (n) => n.type === "VariableDeclarator" && n.id.name === name)[0].init;

function expectText(html, raw) {
  expect(html).not.toContain(raw);
  expect(html).toContain(esc(raw));
}

describe.each(HOSTILE)("teacher-typed %s", (evil) => {
  const assignment = { title: evil, dueDate: evil, allowedFileTypes: "document", totalPoints: 10, sectionId: "c" };

  it("is text on the student's assignment cards", () => {
    const { code, ast } = parsed("student.js");
    const cards = templates(ast, code, "loadEverything", "row");
    expect(cards).toHaveLength(3);
    const scope = {
      a: assignment, aDoc: { id: "a1" }, s: { status: "pending" }, esc, isDone: false, isNew: false,
      instructionsText: () => "", materialBlock: () => "", uploadFolderBlock: "", instructionsFileBlock: "",
      isPastDue: () => false, renderQuizIntro: () => "", renderSubmitForm: () => "", renderSubmittedWork: () => "",
      actionsBlock: "", oldGradeLine: "", statusLabel: "", penaltyNote, maxAfterReturns, RETURN_PENALTY,
    };
    cards.forEach((card) => expectText(run(code, card, scope), evil));
  });

  it("is text in the teacher's subject and section lists", () => {
    const { code, ast } = parsed("teacher.js");
    const subject = templates(ast, code, "loadSubjects", "row")[0];
    const html = run(code, subject, { d: { id: "s1" }, s: { name: evil, gradeLevel: evil, schoolYear: evil, term: evil }, escAttr });
    expectText(html, evil);
    const section = templates(ast, code, "loadSections", "row")[0];
    expectText(run(code, section, { d: { id: "c1" }, s: { sectionName: evil, joinCode: evil }, escAttr }), evil);
  });

  it("is text in the teacher's assignment list", () => {
    const { code, ast } = parsed("teacher.js");
    const rowHtml = run(code, constInit(ast, "loadAssignments", "rowHtml"),
      { toPrintUrl: () => null, quizSizeLabel: () => "", escAttr, isHttpUrl });
    const html = rowHtml({ id: "a1", data: () => ({ ...assignment, instructions: evil }) });
    expectText(html, evil);
  });

  it("is text in the teacher's bell and missing-work overview", () => {
    const box = { innerHTML: "", querySelectorAll: () => [] };
    const row = { subjectId: "s", sectionId: "c", assignmentId: "a", title: evil, subjectName: evil, sectionName: evil, count: 1 };
    lift("teacher.js", "renderNotifDropdown", {
      lastNotifications: { submissions: [row], leaves: [row], redos: [row], joins: [{ ...row, students: [] }] },
      el: () => box, escAttr, displayStudentName: (n) => n || "",
    })();
    expectText(box.innerHTML, evil);
    const overview = lift("teacher.js", "renderNotRespondingOverview", { escAttr });
    expectText(overview([{ subjectName: evil, sections: [{ sectionName: evil, rows: [], enrolledTotal: 0, expectedCount: 0, submittedCount: 0 }] }]), evil);
  });
});

describe("links typed by a teacher", () => {
  const BAD = `javascript:alert(1)//drive.google.com/file/d/abc/view`;

  it("never become clickable on the student page unless they are http(s)", () => {
    const { code, ast } = parsed("student.js");
    const block = run(code, constInit(ast, "loadEverything", "uploadFolderBlock"),
      { a: { uploadFolderLink: BAD }, esc, isHttpUrl, openInChromeButton: () => "" });
    expect(block).not.toContain("javascript:");
    const materialBlock = lift("student.js", "materialBlock", {
      esc, isHttpUrl, toEmbedUrl, toDownloadUrl, embedBlockFor, extractFirstEmbeddableUrl,
      usesIosFileCard: () => false, openInChromeButton: () => "",
    });
    expect(materialBlock({ instructionsLink: BAD })).not.toContain("javascript:");
    expect(materialBlock({ instructionsLink: `https://drive.google.com/file/d/a"onmouseover="x/view` }))
      .not.toContain(`"onmouseover="x`);
  });

  it("never become clickable in the teacher's assignment list unless they are http(s)", () => {
    const { code, ast } = parsed("teacher.js");
    const rowHtml = run(code, constInit(ast, "loadAssignments", "rowHtml"),
      { toPrintUrl: () => null, quizSizeLabel: () => "", escAttr, isHttpUrl });
    const html = rowHtml({ id: "a1", data: () => ({ title: "t", instructionsLink: BAD, uploadFolderLink: BAD }) });
    expect(html).not.toContain("javascript:");
  });
});

describe("links on the teacher's review screens", () => {
  const BAD = "javascript:alert(1)";
  const open = "<a href=";

  it("keeps the upload folder above the submissions unclickable unless it is http(s)", () => {
    const render = (uploadFolderLink) => {
      const box = {};
      lift("teacher.js", "renderAssignmentContext", {
        el: () => box, escAttr, isHttpUrl, embedBlockFor, extractFirstEmbeddableUrl, openInChromeButton: () => "",
      })({ uploadFolderLink });
      return box.innerHTML;
    };
    expect(render("https://example.com/folder")).toContain(open);
    expect(render(BAD)).not.toContain(open);
  });

  it("keeps the rubric link in the review form unclickable unless it is http(s)", async () => {
    const review = async (rubricReferenceLink) => {
      const box = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
      const docs = { submissions: { assignmentId: "a1", status: "pending" }, assignments: { totalPoints: 10, rubricReferenceLink } };
      const openReview = lift("teacher.js", "openReview", {
        db: {}, doc: (_db, col) => col, getDoc: async (col) => ({ data: () => docs[col] }),
        el: () => box, escAttr, isHttpUrl, toEmbedUrl, maxAfterReturns, penaltyNote, quizAutoScores: new Map(),
      });
      // Only the markup matters; wiring the buttons needs a real page.
      await openReview("s1").catch(() => {});
      return box.innerHTML;
    };
    expect(await review("https://example.com/rubric")).toContain(open);
    const html = await review(BAD);
    expect(html).toContain("Your rubric (reference)");
    expect(html).not.toContain(open);
  });
});

// ---------- numbers stored by teachers ----------
describe("stored numbers on the student page", () => {
  const card = (totalPoints) => {
    const { code, ast } = parsed("student.js");
    return run(code, templates(ast, code, "loadEverything", "row").find((t) => code.slice(t.start, t.end).includes("Total points")), {
      a: { title: "t", allowedFileTypes: "document", totalPoints }, aDoc: { id: "a1" }, esc, isNew: false, isDone: false,
      instructionsText: () => "", materialBlock: () => "", instructionsFileBlock: "", uploadFolderBlock: "",
      isPastDue: () => true, renderQuizIntro: () => "", renderSubmitForm: () => "",
    });
  };
  const oldGrade = (score, totalPoints) => {
    const { code, ast } = parsed("student.js");
    return run(code, constInit(ast, "loadEverything", "oldGradeLine"),
      { s: { status: "returned", finalGrade: { score } }, a: { totalPoints }, hasOldGrade: true, esc });
  };
  const result = (score, totalPoints) =>
    lift("student.js", "renderResult", { penaltyNote, esc })({ finalGrade: { score } }, { totalPoints });
  const intro = (quiz) => lift("student.js", "renderQuizIntro", {
    quizNeedsApp: () => false, quizCount, quizFullscreenSupported: () => true, QUIZ_BREACH_LIMIT: 3, esc,
  })("a1", { quiz });

  it("are text", () => {
    for (const html of [card(ATTACK), oldGrade(ATTACK, 10), oldGrade(5, ATTACK), result(ATTACK, 10), result(5, ATTACK),
      intro({ questionCount: ATTACK }), intro({ questionCount: 10, secondsPerItem: ATTACK })]) {
      expectText(html, ATTACK);
    }
    expectText(intro({ questionCount: ATTACK, drawCount: 0 }), ATTACK);
  });

  it.each([[10, "10"], [0, "0"], [null, "null"], [undefined, "undefined"]])("show %s as before", (value, shown) => {
    expect(card(value)).toContain(`Total points: ${shown}</div>`);
    expect(oldGrade(value, value)).toContain(`: ${shown} / ${shown}</p>`);
    expect(result(value, value)).toContain(value === undefined ? "Graded" : `<strong>${shown} / ${shown}</strong>`);
  });
});

describe("stored numbers on the teacher's page", () => {
  const sizeLabel = lift("teacher.js", "quizSizeLabel", { quizCount, escAttr });
  const summary = (score, totalPoints) => {
    const box = {};
    lift("teacher.js", "renderScoresSummary", { el: () => box, escAttr, displayStudentName: (n) => n, maxAfterReturns })(
      [{ status: "published", studentName: "A", finalGrade: { score } }], totalPoints);
    return box.innerHTML;
  };

  it("are text in the quiz size, assignment list and scores summary", () => {
    expectText(sizeLabel({ quiz: { questionCount: ATTACK } }), ATTACK);
    expect(sizeLabel({ quiz: { questionCount: 30, drawCount: ATTACK } })).toBe("30 items");
    const { code, ast } = parsed("teacher.js");
    const rowHtml = run(code, constInit(ast, "loadAssignments", "rowHtml"),
      { toPrintUrl: () => null, quizSizeLabel: sizeLabel, escAttr, isHttpUrl });
    expectText(rowHtml({ id: "a1", data: () => ({ title: "t", allowedFileTypes: "quiz", quiz: { secondsPerItem: ATTACK } }) }), ATTACK);
    expectText(summary(ATTACK, 10), ATTACK);
    expectText(summary(5, ATTACK), ATTACK);
  });

  it("show normal, zero and missing values as before", () => {
    expect(sizeLabel({ quiz: { questionCount: 30, drawCount: 10 } })).toBe("30-item bank · 10 each");
    expect(sizeLabel({ quiz: { questionCount: 0 } })).toBe("0 items");
    expect(summary(0, 10)).toContain("<td>0/10</td>");
    expect(summary(undefined, undefined)).toContain("<td>—/—</td>");
    expect(summary(null, 0)).toContain("<td>—/0</td>");
  });
});

// Guard: walk every HTML template (and innerHTML / insertAdjacentHTML value),
// follow what can end up in the output, and fail on a typed field that did not
// go through esc()/escAttr(). Text used elsewhere (textContent, alert, file
// names, copied messages) is never reached, so it needs no entry here.
const FIELDS = new Set(["title", "subjectName", "sectionName", "teacherName", "name", "listName", "matchedExisting",
  "lesson", "gradeLevel", "schoolYear", "term", "dueDate", "instructions", "allowedFileTypes", "joinCode",
  "link", "demoLink", "instructionsLink", "uploadFolderLink", "rubricReferenceLink", "photoURL",
  "studentName", "studentEmail", "email", "teacher", "section", "subject",
  // Numbers as stored: the value in the database may be any type.
  "totalPoints", "secondsPerItem", "questionCount", "drawCount", "score", "examMax", "manualExams", "manualScores"]);
// Document ids (and fields that hold one) are stored values too: any x.id,
// x.sectionId, x.studentUID, x.status, or a bare id variable. A bare id name is
// reported even when its value is known, since it may come from a data- attribute.
const ID_PROPERTY = /^(id|status|studentUID)$|Id$/;
const ID_NAME = /^(id|target)$|Id$|UID$/;
// Objects whose entries (map[key]) are such numbers.
const NUMBER_MAPS = new Set(["examMax", "manualExams", "manualScores"]);
// Calls that hand back a stored number as it is.
const RAW_CALLS = new Set(["quizCount"]);
// Functions returning plain text that their callers put into markup.
const HTML_BUILDERS = new Set(["quizSizeLabel"]);
// Bare variables (mostly parameters) that carry those values.
const NAMES = new Set(["name", "title", "subjectName", "sectionName", "lesson", "email", "assignmentTitle", "defaultDescription", "src", "url", "totalPoints"]);
const PASS_THROUGH = new Set(["displayStudentName", "shortDate", "joinLinkFor", "String", "draftReportDescription"]);
// Reviewed exceptions, by exact source text. Add one only with a reason.
const ALLOWED = new Set([]);

function rawFields(file, code = src(file)) {
  const ast = parseAst(code);
  const text = (n) => code.slice(n.start, n.end);
  const bad = new Set();
  const isFunction = (n) => /Function/.test(n.type);
  // Each name's values, per enclosing function (const x = ..., x += ..., x.push(...)).
  const scopes = [];
  // `[data-x="${id}"]` handed to querySelector is a selector, not markup.
  const selectors = new Set();
  (function collect(n, chain) {
    const next = isFunction(n) ? [...chain, new Map()] : chain;
    const add = (id, value) => {
      const m = next[next.length - 1];
      m.set(id, [...(m.get(id) || []), value]);
    };
    if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init) add(n.id.name, n.init);
    if (n.type === "AssignmentExpression" && n.left.type === "Identifier") add(n.left.name, n.right);
    if (n.type === "CallExpression" && n.callee.property?.name === "push" && n.callee.object.type === "Identifier") {
      n.arguments.forEach((v) => add(n.callee.object.name, v));
    }
    if (n.type === "CallExpression" && /^(querySelector(All)?|matches|closest)$/.test(n.callee.property?.name)) {
      n.arguments.forEach((v) => selectors.add(v));
    }
    const roots = [];
    if (n.type === "TemplateLiteral" && !selectors.has(n) && n.quasis.some((q) => /<\/?[a-zA-Z]|="/.test(q.value.raw))) roots.push(...n.expressions);
    if (n.type === "AssignmentExpression" && /\.(inner|outer)HTML$/.test(text(n.left))) roots.push(n.right);
    if (n.type === "CallExpression" && /insertAdjacentHTML$/.test(text(n.callee))) roots.push(n.arguments[1]);
    if (n.type === "FunctionDeclaration" && HTML_BUILDERS.has(n.id.name)) {
      find(n.body, (m) => m.type === "ReturnStatement").forEach((r) => roots.push(r.argument));
    }
    roots.forEach((r) => scopes.push([r, next]));
    CHILD_KEYS(n).forEach((c) => collect(c, next));
  })(ast, [new Map()]);

  const report = (n) => {
    const line = code.slice(0, n.start).split("\n").length;
    if (!ALLOWED.has(text(n))) bad.add(`${file}:${line} ${text(n)}`);
  };
  function isNumberMap(n, chain, seen = new Set()) {
    if (!n || seen.has(n)) return false;
    seen.add(n);
    if (n.type === "ChainExpression") return isNumberMap(n.expression, chain, seen);
    if (n.type === "MemberExpression") return !n.computed && NUMBER_MAPS.has(n.property.name);
    if (n.type === "LogicalExpression") return isNumberMap(n.left, chain, seen) || isNumberMap(n.right, chain, seen);
    if (n.type !== "Identifier") return false;
    return NUMBER_MAPS.has(n.name)
      || (chain.findLast((m) => m.has(n.name))?.get(n.name) || []).some((v) => isNumberMap(v, chain, seen));
  }
  function check(n, chain, seen) {
    if (!n) return;
    const go = (m, c = chain) => check(m, c, seen);
    switch (n.type) {
      case "TemplateLiteral": n.expressions.forEach((e) => go(e)); break;
      case "ConditionalExpression": go(n.consequent); go(n.alternate); break;
      case "LogicalExpression": if (n.operator !== "&&") go(n.left); go(n.right); break;
      case "BinaryExpression": if (n.operator === "+") { go(n.left); go(n.right); } break;
      case "ArrayExpression": n.elements.forEach((e) => go(e)); break;
      case "AwaitExpression": go(n.argument); break;
      case "ChainExpression": go(n.expression); break;
      case "MemberExpression":
        // x.dataset.name is the name of a data- attribute, not a stored value.
        if (n.object.property?.name === "dataset" && NUMBER_MAPS.has(n.property.name)) break;
        if (n.computed ? isNumberMap(n.object, chain) : FIELDS.has(n.property.name) || ID_PROPERTY.test(n.property.name)) report(n);
        break;
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        if (n.body.type !== "BlockStatement") go(n.body);
        else find(n.body, (m) => m.type === "ReturnStatement").forEach((r) => go(r.argument));
        break;
      case "CallExpression": {
        const callee = text(n.callee);
        if (callee === "esc" || callee === "escAttr") break;
        if (RAW_CALLS.has(callee)) report(n);
        else if (PASS_THROUGH.has(callee)) n.arguments.forEach((a) => go(a));
        else if (/\.(map|flatMap)$/.test(callee)) go(n.arguments[0]);
        else if (/\.(join|filter|trim|toUpperCase|replace|slice|sort)$/.test(callee)) go(n.callee.object);
        else if (/^section(Map|Names)\.get$/.test(callee)) report(n);
        else if (callee === "embedBlockFor") find(n, (m) => m.type === "Property" && m.key.name === "label").forEach((p) => go(p.value));
        break;
      }
      case "Identifier": {
        if (ID_NAME.test(n.name)) { report(n); break; }
        const at = chain.findLastIndex((m) => m.has(n.name));
        if (at >= 0) {
          for (const value of chain[at].get(n.name)) {
            if (seen.has(value)) continue;
            seen.add(value);
            check(value, chain.slice(0, at + 1), seen);
          }
        } else if (NAMES.has(n.name)) report(n);
        break;
      }
    }
  }
  scopes.forEach(([root, chain]) => check(root, chain, new Set()));
  return [...bad];
}

describe("no typed field goes into markup unescaped", () => {
  it("the guard catches a raw field, also through a variable, a list or a ternary", () => {
    const bad = rawFields("x.js", `function f(a, d) {
      const rows = [];
      rows.push(a.lesson);
      list.innerHTML = rows.join("");
      const meta = [a.dueDate ? \`Due \${a.dueDate}\` : ""].join("");
      box.innerHTML = \`<b>\${a.title || "-"}</b><i>\${meta}</i><u>\${esc(a.name)}</u>\${d.key}\`;
      note.textContent = \`\${a.sectionName}\`;
    }`);
    expect(bad.map((b) => b.split(" ")[1]).sort()).toEqual(["a.dueDate", "a.lesson", "a.title"]);
  });

  it("the guard also follows stored numbers", () => {
    const bad = rawFields("x.js", `function quizSizeLabel(a) { const d = a.quiz?.drawCount; return d + " each"; }
    function f(a, s, section) {
      const examMax = { ...(section.manualExams || {}) };
      const scores = s.manualScores || {};
      const v = scores[ex.key];
      const n = quizCount(a);
      box.innerHTML = \`<b>\${v ?? ""}</b><i>\${examMax[ex.key]}</i><u>\${n}</u><s>\${s.finalGrade?.score ?? 0}</s><em>\${a?.totalPoints}</em><p>\${escAttr(a.totalPoints)}\${Number(a.totalPoints) || 0}\${rows[0]}</p>\`;
    }`);
    expect(bad.map((b) => b.slice(b.indexOf(" ") + 1)).sort())
      .toEqual(["a.quiz?.drawCount", "a?.totalPoints", "examMax[ex.key]", "quizCount(a)", "s.finalGrade?.score", "scores[ex.key]"]);
  });

  it("the guard also follows ids, and leaves selectors alone", () => {
    const bad = rawFields("x.js", `function f(d, s, id) {
      const listId = d.dataset.list;
      box.innerHTML = \`<b data-a="\${d.id}" data-b="\${s.studentUID}" class="status-\${s.status}" id="x-\${listId}">\${id}\${esc(d.id)}</b>\`;
      box.querySelector(\`[data-a="\${d.id}"]\`);
    }`);
    expect(bad.map((b) => b.slice(b.indexOf(" ") + 1)).sort())
      .toEqual(["d.id", "id", "listId", "s.status", "s.studentUID"]);
  });

  it.each(["student.js", "teacher.js"])("%s", (file) => {
    expect(rawFields(file)).toEqual([]);
  });
});
