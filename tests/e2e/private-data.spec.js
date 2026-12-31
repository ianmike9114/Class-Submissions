// Flows around the owner-only class lists and quiz questions, on records in the
// new shape, records not moved yet, and the move itself. Runs with
// flows.spec.js (`npm run e2e:flows`), emulators only.

import { test, expect } from "@playwright/test";
import { doc, setDoc, getDoc, getDocs, collection } from "firebase/firestore";
import { initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEnvironment, seedTeacher, resetData, blockProduction, trackPageErrors, signIn, PROJECT, allowSuperAdminInRules } from "./helpers.js";

const TEACHER = "teacher.lists@test.com";
const STUDENT = "pedro.student@test.com";
const OLD = "maria.student@test.com";

test.describe.configure({ mode: "serial" });
test.setTimeout(120000);

test.beforeAll(async () => {
  await resetData();
  await seedTeacher(TEACHER);
});

test.beforeEach(async ({ page }) => {
  await blockProduction(page);
  page.on("dialog", (d) => d.accept());
  page.on("console", (m) => { if (m.type() === "error") console.log("[console]", m.text().slice(0, 200)); });
});

async function admin(fn) {
  const env = await testEnvironment();
  let out;
  await env.withSecurityRulesDisabled(async (ctx) => { out = await fn(ctx.firestore()); });
  return out;
}
const read = (col, id) => admin(async (db) => (await getDoc(doc(db, col, id))).data());
const all = (col) => admin(async (db) => (await getDocs(collection(db, col))).docs.map((d) => ({ id: d.id, ...d.data() })));
const write = (col, id, data) => admin((db) => setDoc(doc(db, col, id), data));

async function open(browserPage, email, name, path) {
  const p = await browserPage.context().browser().newPage();
  await blockProduction(p);
  p.on("dialog", (d) => { if (d.type() === "alert") console.log("[alert]", d.message()); d.accept(); });
  p.on("console", (m) => { if (m.type() === "error") console.log("[console]", m.text().slice(0, 200)); });
  await signIn(p, email, name, path);
  return p;
}
async function teacherPage(page) {
  const p = await open(page, TEACHER, "Teacher Lists");
  await p.waitForURL(/teacher\.html/);
  return p;
}
async function openSubject(t, subject) {
  await t.locator("#go-home").click();
  await t.locator("#subjects-list .card", { hasText: subject }).locator("[data-open]").first().click();
}
async function openSection(t, subject, section) {
  await openSubject(t, subject);
  await t.locator("#sections-list .card", { hasText: section }).locator("[data-open]").click();
  await expect(t.locator("#section-view-name")).toHaveText(section);
}
// The score table loads when the overview is opened; the section view can
// re-render (and close it) while its lists are still arriving.
async function openScores(t) {
  await expect(async () => {
    const box = t.locator("#activities-summary details");
    if ((await box.getAttribute("open")) === null) await box.locator("summary").click();
    await expect(t.locator("#activities-scores table").first()).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 20000 });
}
async function uidOf(p) {
  return p.evaluate(async () => { const { auth } = await import("/js/firebase-config.js"); await auth.authStateReady(); return auth.currentUser.uid; });
}
async function startQuiz(p, title) {
  await p.locator("#tab-quizzes").click();
  await p.locator(`#quizzes-list .card[data-title="${title}"] [data-start-quiz]`).click();
}
async function passFullScreenGate(p) {
  const gate = p.locator(".quiz-fs-gate");
  if (await gate.isVisible()) {
    await gate.locator(".quiz-fs-btn").click();
    await expect(gate).toBeHidden();
  }
}
async function answerItems(p, count) {
  const prompts = [];
  for (let i = 0; i < count; i++) {
    prompts.push(await p.locator(".quiz-q").textContent());
    await p.locator('.quiz-choice[data-val="true"]').click();
    await p.locator(".quiz-next").click();
  }
  return prompts;
}
const cachedText = (p) => p.evaluate(() => Object.keys(localStorage)
  .filter((k) => k.startsWith("lms.asgCache")).map((k) => localStorage.getItem(k)).join(""));

let joinCode = "";
let sectionId = "";

test("new section and class list are saved to the private record only", async ({ page }) => {
  const errors = trackPageErrors(page);
  const t = await teacherPage(page);
  await t.locator("#view-subjects summary", { hasText: "Add subject" }).click();
  await t.fill("#subject-name", "Lists Subject");
  await t.selectOption("#subject-grade", "Grade 12");
  await t.fill("#subject-year", "2026-2027");
  await t.locator("#add-subject-form button[type=submit]").click();
  await t.locator("#subjects-list [data-open]").first().click();
  await t.fill("#section-name", "Section Lists");
  await t.locator("#add-section-form button[type=submit]").click();
  const code = t.locator("#sections-list code").first();
  await expect(code).toHaveText(/^[A-Z0-9]{4,}$/);
  joinCode = (await code.textContent()).trim();
  await t.locator("#sections-list [data-open]").first().click();

  await t.locator("#view-section summary", { hasText: "Section Settings" }).click();
  await t.fill("#roster-manual-names", "Penduko, Pedro\nMakiling, Maria");
  await t.locator("#roster-add-manual").click();
  await t.locator('[data-gender-index="0"]').selectOption("Male");
  await t.locator('[data-gender-index="1"]').selectOption("Female");
  await t.locator("#roster-save").click();
  await expect(t.locator("#roster-message")).toContainText("Saved 2");
  await t.close();

  const [section] = await all("sections");
  sectionId = section.id;
  expect(section).not.toHaveProperty("roster");
  expect(section).not.toHaveProperty("joinCode");
  expect(await read("classPrivate", sectionId)).toEqual({
    ownerEmail: TEACHER, joinCode,
    roster: [{ name: "PENDUKO, PEDRO", gender: "Male" }, { name: "MAKILING, MARIA", gender: "Female" }],
  });
  expect((await read("joinCodes", joinCode)).names).toEqual(["PENDUKO, PEDRO", "MAKILING, MARIA"]);
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("student picks a name from the code, teacher sees lists, records and score table", async ({ page }) => {
  const errors = trackPageErrors(page);
  await signIn(page, STUDENT, "Some Google Name", `/index.html?code=${joinCode}`);
  await page.waitForURL(/student\.html/);
  await page.selectOption("#join-name-select", "PENDUKO, PEDRO");
  await page.locator("#join-name-confirm").click();
  await expect(page.locator("#waiting-approval")).toBeVisible({ timeout: 15000 });

  const t = await teacherPage(page);
  await openSection(t, "Lists Subject", "Section Lists");
  await t.locator("[data-qr-toggle] summary").click();
  await expect(t.locator("#add-student-panel")).toContainText(`student.html?code=${joinCode}`);
  await expect(t.locator(".invite-name-select option")).toHaveCount(3);
  await t.locator("#open-enrolled-section").click();
  await t.locator("[data-approve-enrollment]").first().click();
  await expect(t.locator("[data-approve-enrollment]")).toHaveCount(0);
  await expect(t.locator("#enrolled-list")).toContainText("MALE");
  await expect(t.locator("#enrolled-list")).toContainText("PENDUKO, PEDRO");

  await openSection(t, "Lists Subject", "Section Lists");
  await t.locator("#view-section summary", { hasText: "Create" }).click();
  await t.locator('[data-create-type="assignment"]').click();
  await t.fill("#assignment-title", "Lists Essay");
  await t.fill("#assignment-total-points", "10");
  await t.locator("#create-submit-btn").click();
  await expect(t.locator("#assignments-list")).toContainText("Lists Essay");
  await openSection(t, "Lists Subject", "Section Lists");
  await openScores(t);
  await expect(t.locator("#activities-scores")).toContainText("MALE");
  await t.locator("#view-records-btn").click();
  await expect(t.locator("#records-table")).toContainText("MAKILING, MARIA");
  await expect(t.locator("#records-table")).toContainText("Female");
  await t.close();
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("question-bank quiz: create, take, resume, review and edit with questions kept apart", async ({ page }) => {
  const errors = trackPageErrors(page);
  let t = await teacherPage(page);
  await openSection(t, "Lists Subject", "Section Lists");
  await t.locator("#view-section summary", { hasText: "Create" }).click();
  await t.locator('[data-create-type="quiz"]').click();
  await t.fill("#assignment-title", "Bank Quiz");
  const builder = t.locator("#assignment-quiz-builder");
  for (let i = 0; i < 6; i++) {
    await builder.locator(".qb-add").click();
    await builder.locator(".qb-item").nth(i).locator("select.qb-type").selectOption("tf");
    await builder.locator(".qb-item").nth(i).locator('textarea[data-f="prompt"]').fill(`Banked statement ${i + 1}.`);
  }
  await builder.locator(".qb-draw").selectOption("5");
  await t.locator("#create-submit-btn").click();
  await expect(t.locator("#assignments-list")).toContainText("6-item bank", { timeout: 15000 });

  const quiz = (await all("assignments")).find((a) => a.title === "Bank Quiz");
  expect(quiz.quiz).not.toHaveProperty("questions");
  expect(quiz.quiz).toMatchObject({ questionCount: 6, drawCount: 5 });
  expect((await read("quizItems", quiz.id)).questions).toHaveLength(6);

  await signIn(page, STUDENT, "Some Google Name");
  await page.waitForURL(/student\.html/);
  await expect(page.locator("#quizzes-list")).toContainText("5 items");
  await startQuiz(page, "Bank Quiz");
  await expect(page.locator(".quiz-progress-text")).toHaveText("Item 1 of 5");
  await passFullScreenGate(page);
  const first = await answerItems(page, 2);
  expect(await cachedText(page)).not.toContain("Banked statement");

  await page.reload();
  await startQuiz(page, "Bank Quiz");
  await expect(page.locator(".quiz-progress-text")).toHaveText("Item 3 of 5");
  await passFullScreenGate(page);
  const rest = await answerItems(page, 3);
  expect(new Set([...first, ...rest]).size).toBe(5);
  await expect(page.locator(".quiz-overlay")).toHaveCount(0, { timeout: 15000 });
  const uid = await uidOf(page);
  const sub = await read("submissions", `${quiz.id}_${uid}`);
  const byId = new Map((await read("quizItems", quiz.id)).questions.map((q) => [q.id, q.prompt]));
  expect(sub.quizServed.map((id) => byId.get(id))).toEqual([...first, ...rest]);

  await openSection(t, "Lists Subject", "Section Lists");
  await t.locator(`#assignments-list [data-open="${quiz.id}"]`).click();
  await expect(t.locator("#submissions-list")).toContainText("/ 5");
  await expect(t.locator("#submissions-list")).toContainText("Banked statement");
  await t.locator("#view-assignment summary", { hasText: "Edit assignment" }).click();
  const edit = t.locator("#edit-assignment-quiz-builder");
  await expect(edit.locator(".qb-item")).toHaveCount(6);
  await edit.locator(".qb-item").first().locator('textarea[data-f="prompt"]').fill("Banked statement one, edited.");
  await t.locator("#edit-assignment-form button[type=submit]").click();
  await expect.poll(async () => (await read("quizItems", quiz.id)).questions[0].prompt).toBe("Banked statement one, edited.");
  await expect.poll(async () => (await read("assignments", quiz.id)).quiz.questions).toBeUndefined();

  await t.close();

  // A hand-made submission can list the whole bank (the rules don't cap it):
  // the real draw is pre-filled, the longer list is flagged and left blank.
  const scoreBox = `[id="score-${quiz.id}_${uid}"]`;
  const review = async () => {
    const p = await teacherPage(page);
    await openSection(p, "Lists Subject", "Section Lists");
    await p.locator(`#assignments-list [data-open="${quiz.id}"]`).click();
    await p.locator(`[data-review="${quiz.id}_${uid}"]`).click();
    await expect(p.locator(scoreBox)).toBeVisible();
    return p;
  };
  t = await review();
  await expect(t.locator(scoreBox)).not.toHaveValue("");
  await expect(t.locator("#submissions-list")).not.toContainText("gives each student 5.");
  await t.close();

  await write("submissions", `${quiz.id}_${uid}`, { ...sub, quizServed: [...byId.keys()] });
  t = await review();
  await expect(t.locator("#submissions-list")).toContainText("lists 6 items, but this quiz gives each student 5.");
  await expect(t.locator(scoreBox)).toHaveValue("");
  await t.close();

  // Deleting the quiz removes its questions with it.
  t = await teacherPage(page);
  await openSection(t, "Lists Subject", "Section Lists");
  t.removeAllListeners("dialog");
  t.on("dialog", (d) => d.accept("Bank Quiz"));
  await t.locator(`#assignments-list details.menu:has([data-delete-assignment="${quiz.id}"]) summary`).click();
  await t.locator(`[data-delete-assignment="${quiz.id}"]`).click();
  await expect.poll(async () => (await read("quizItems", quiz.id)) ?? null).toBeNull();
  await t.close();
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("questions that fail to load after starting can be retried", async ({ page }) => {
  await write("assignments", "retryQuiz", {
    ownerEmail: TEACHER, sectionId, subjectId: (await read("sections", sectionId)).subjectId, type: "assignment",
    title: "Retry Quiz", allowedFileTypes: "quiz", totalPoints: 5, createdAt: Date.now(),
    quiz: { secondsPerItem: 120, drawCount: 0, questionCount: 5 },
  });
  await write("quizItems", "retryQuiz", {
    ownerEmail: TEACHER, questions: [1, 2, 3, 4, 5].map((i) => ({ id: `r${i}`, type: "tf", prompt: `Retry item ${i}` })),
  });
  const rules = readFileSync("firestore.rules", "utf8");
  const load = (text) => initializeTestEnvironment({ projectId: PROJECT, firestore: { host: "127.0.0.1", port: 8080, rules: text } });

  await signIn(page, STUDENT, "Some Google Name");
  await page.waitForURL(/student\.html/);
  const card = page.locator('#quizzes-list .card[data-title="Retry Quiz"]');
  await load(rules.replace("match /quizItems/{assignmentId} {", "match /quizItemsOff/{assignmentId} {"));
  try {
    await startQuiz(page, "Retry Quiz");
    await expect(card).toContainText("questions didn't load");
    await expect(card.locator("[data-start-quiz]")).toHaveText("Try again");
    await expect(page.locator(".quiz-overlay")).toHaveCount(0);
  } finally {
    await load(rules);
  }
  await card.locator("[data-start-quiz]").click();
  await expect(page.locator(".quiz-progress-text")).toHaveText("Item 1 of 5");
  await passFullScreenGate(page);
  await answerItems(page, 5);
  await expect(page.locator(".quiz-overlay")).toHaveCount(0, { timeout: 15000 });
  const sub = await read("submissions", `retryQuiz_${await uidOf(page)}`);
  expect(sub.quizLog.resumes).toBe(0);
});

test("records not moved yet keep working, and the move changes nothing anyone sees", async ({ page }) => {
  const errors = trackPageErrors(page);
  await signIn(page, OLD, "Maria Google");
  await page.waitForURL(/student\.html/);
  const uid = await uidOf(page);
  const owned = { ownerEmail: TEACHER };
  const roster = [{ name: "MAKILING, MARIA", gender: "Female" }, { name: "PENDUKO, PEDRO", gender: "Male" }];
  const questions = [1, 2, 3, 4, 5, 6].map((i) => ({ id: `o${i}`, type: "tf", prompt: `Old item ${i}` }));
  const answers = Object.fromEntries(questions.map((q, i) => [q.id, i % 2 === 0]));
  const base = { ...owned, subjectId: "jSubj", sectionId: "jSec", type: "assignment", createdAt: 1, dueDate: "2099-01-31" };
  await write("subjects", "jSubj", { ...owned, name: "Journey Subject" });
  await write("sections", "jSec", { ...owned, subjectId: "jSubj", sectionName: "Journey Section", joinCode: "JRNY22", roster, manualExams: { termExam: 50 } });
  await write("joinCodes", "JRNY22", { ...owned, sectionId: "jSec" });
  await write("assignments", "jEssay", { ...base, title: "J Essay", allowedFileTypes: "document", totalPoints: 10, component: "written" });
  for (const id of ["jQuizDone", "jQuizOld"]) {
    await write("assignments", id, {
      ...base, title: id === "jQuizDone" ? "J Quiz Done" : "J Quiz Open", allowedFileTypes: "quiz", totalPoints: 4,
      component: "written", quiz: { secondsPerItem: 120, drawCount: 4, questions },
    });
    await write("quizKeys", id, { assignmentId: id, ...owned, answers });
  }
  await write("enrollments", "randomJourneyId", {
    ...owned, studentUID: uid, studentEmail: OLD, studentName: "MAKILING, MARIA", subjectId: "jSubj",
    sectionId: "jSec", sectionName: "Journey Section", subjectName: "Journey Subject", manualScores: { termExam: 41 },
  });
  const done = { ...owned, studentUID: uid, studentName: "MAKILING, MARIA" };
  await write("submissions", `jEssay_${uid}`, { ...done, assignmentId: "jEssay", status: "published", link: "https://example.com/x", submittedAt: 1, publishedAt: 2, finalGrade: { score: 9, feedback: "Good" } });
  // No quizServed: an older submission, scored by rebuilding the draw.
  await write("submissions", `jQuizDone_${uid}`, { ...done, assignmentId: "jQuizDone", status: "pending", submittedAt: 3, quizAnswers: Object.fromEntries(questions.map((q) => [q.id, true])), link: "" });

  // A second student joins an unmoved section by its code, picking from the list.
  const second = await open(page, "new.pupil@test.com", "New Pupil", "/index.html?code=JRNY22");
  await second.waitForURL(/student\.html/);
  await second.selectOption("#join-name-select", "PENDUKO, PEDRO");
  await second.locator("#join-name-confirm").click();
  await expect(second.locator("#waiting-approval")).toBeVisible({ timeout: 15000 });
  await second.close();

  // An old-format quiz is taken on the new page.
  await page.reload();
  await startQuiz(page, "J Quiz Open");
  await expect(page.locator(".quiz-progress-text")).toHaveText("Item 1 of 4");
  await passFullScreenGate(page);
  await answerItems(page, 4);
  await expect(page.locator(".quiz-overlay")).toHaveCount(0, { timeout: 15000 });
  expect(await cachedText(page)).not.toContain("Old item");

  const snapshot = async () => {
    const seen = {};
    await page.reload();
    await page.locator("#tab-quizzes").click();
    await expect(page.locator('#quizzes-list .card[data-title="J Quiz Done"]')).toBeAttached();
    await page.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
    await expect(page.locator("#quizzes-list")).toContainText("J Quiz Open");
    seen.studentQuizzes = await page.locator("#quizzes-list").innerText();
    await page.locator("#tab-assignments").click();
    await page.locator('.outline-item[data-title="J Essay"]').first().click();
    await expect(page.locator('.card[data-title="J Essay"]')).toContainText("9 / 10");
    seen.essay = await page.locator('.card[data-title="J Essay"]').innerText();

    const t = await teacherPage(page);
    await openSection(t, "Journey Subject", "Journey Section");
    await expect(t.locator("#sections-list code").first()).toHaveText("JRNY22");
    await openScores(t);
    await expect(t.locator("#activities-scores table").first()).toContainText("MAKILING, MARIA");
    seen.scores = await t.locator("#activities-scores").innerText();
    await t.locator("#view-records-btn").click();
    await expect(t.locator("#records-table table").first()).toContainText("MAKILING, MARIA");
    seen.records = await t.locator("#records-table").innerText();
    await t.locator("#back-to-section-from-records").click();
    await t.locator("#open-enrolled-section").click();
    await expect(t.locator("#enrolled-list")).toContainText("MAKILING, MARIA");
    seen.enrolled = await t.locator("#enrolled-list").innerText();
    for (const [key, id] of [["reviewDone", "jQuizDone"], ["reviewOpen", "jQuizOld"]]) {
      await openSection(t, "Journey Subject", "Journey Section");
      // Empty it first, or the wait below can match the previous quiz's results.
      await t.evaluate(() => { document.getElementById("submissions-list").innerHTML = ""; });
      await t.locator(`#assignments-list [data-open="${id}"]`).click();
      await expect(t.locator("#submissions-list")).toBeVisible();
      await expect(t.locator("#submissions-list")).toContainText("Auto-score");
      await t.evaluate(() => document.querySelectorAll("#submissions-list details").forEach((d) => { d.open = true; }));
      seen[key] = await t.locator("#submissions-list").innerText();
    }
    await t.close();
    // Words and scores only: spacing depends on whether the view had been painted yet.
    return Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, v.replace(/\s+/g, " ").trim()]));
  };

  const before = await snapshot();

  const env = { ...process.env, GCLOUD_PROJECT: PROJECT, LMS_OWNER_EMAIL: TEACHER };
  delete env.LMS_ADMIN_KEY;
  expect(env.FIRESTORE_EMULATOR_HOST).toBeTruthy();
  const backups = mkdtempSync(join(tmpdir(), "lms-move-"));
  execFileSync(process.execPath, ["tools/lms-agent/move-private-data.mjs", "--apply", "--backup-dir", backups], { env, encoding: "utf8" });

  expect(await read("sections", "jSec")).not.toHaveProperty("roster");
  expect((await read("assignments", "jQuizOld")).quiz).not.toHaveProperty("questions");
  expect(await snapshot()).toEqual(before);
  expect(await cachedText(page)).not.toContain("Old item");
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("the join code button rebuilds a missing code record, with names", async ({ browser }) => {
  const email = "super.lists@test.com"; // made up; exists only on the emulator
  await write("sections", "noPointer", { ownerEmail: TEACHER, subjectId: "jSubj", sectionName: "No Pointer", joinCode: "NOPTR2", roster: ["TAMAD, JUAN"] });
  await allowSuperAdminInRules(email);
  // The service worker would serve the config without the test's super admin.
  const ctx = await browser.newContext({ serviceWorkers: "block" });
  const p = await ctx.newPage();
  await blockProduction(p);
  // Served from disk: a second fetch from the little static server can stall.
  const config = readFileSync("js/firebase-config.js", "utf8")
    .replace("export const SUPER_ADMINS = [", `export const SUPER_ADMINS = ["${email}",`);
  await p.route("**/js/firebase-config.js*", (route) => route.fulfill({ contentType: "text/javascript", body: config }));
  p.on("pageerror", (err) => console.log("[pageerror]", err.message));
  p.on("console", (m) => { if (m.type() === "error") console.log("[console]", m.text().slice(0, 200)); });
  p.on("dialog", (d) => d.accept());
  await signIn(p, email, "Super Lists");
  await p.waitForURL(/teacher\.html/);
  await expect(p.locator("#role-badge")).toHaveText(/Admin/, { timeout: 30000 });
  await p.locator("#toggle-settings").click();
  await expect(p.locator("#settings-panel")).toBeVisible();
  await p.locator("#migrate-joincodes-btn").click();
  await expect(p.locator("#migrate-joincodes-message")).toContainText("Done.", { timeout: 15000 });
  await ctx.close();
  expect(await read("joinCodes", "NOPTR2")).toEqual({ sectionId: "noPointer", ownerEmail: TEACHER, names: ["TAMAD, JUAN"] });
  // A moved section's code comes from its private record.
  expect((await read("joinCodes", "JRNY22")).names).toEqual(["MAKILING, MARIA", "PENDUKO, PEDRO"]);
});

test("a section that can't be deleted says so and the button works again", async ({ page }) => {
  const kept = await read("classPrivate", sectionId);
  await write("classPrivate", sectionId, { ...kept, ownerEmail: "someone.else@test.com" });
  const t = await teacherPage(page);
  await openSubject(t, "Lists Subject");
  t.removeAllListeners("dialog");
  const said = [];
  t.on("dialog", (d) => { said.push(d.message()); d.accept("Section Lists"); });
  const del = t.locator(`#sections-list [data-delete-section="${sectionId}"]`);
  await del.click();
  await expect.poll(() => said.join(" | "), { timeout: 15000 }).toContain("Couldn't delete the section");
  await expect(del).toBeEnabled();
  await t.close();
  await write("classPrivate", sectionId, kept);
  expect(await read("sections", sectionId)).toBeTruthy();
});

test("deleting a section removes its private record and join code", async ({ page }) => {
  const code = (await read("classPrivate", sectionId)).joinCode;
  const errors = trackPageErrors(page);
  const t = await teacherPage(page);
  await openSubject(t, "Lists Subject");
  t.removeAllListeners("dialog");
  t.on("dialog", (d) => d.accept("Section Lists"));
  await t.locator(`#sections-list [data-delete-section="${sectionId}"]`).click();
  await expect.poll(async () => (await read("sections", sectionId)) ?? null, { timeout: 20000 }).toBeNull();
  expect(await read("classPrivate", sectionId)).toBeUndefined();
  expect(await read("joinCodes", code)).toBeUndefined();
  await t.close();
  expect(errors, errors.join(" | ")).toEqual([]);
});
