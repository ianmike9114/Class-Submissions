// Lesson Planner flows against the LOCAL Firebase emulators (never
// production). Every name, date and topic here is made up.
import { test, expect } from "@playwright/test";
import { doc, getDoc } from "firebase/firestore";
import { resetData, seedTeacher, seedDocs, readDoc, setTestRules, openAsAdmin, testEnvironment } from "./helpers.js";
import { docxBuffer, table } from "../fixtures/make-docx.mjs";

const OWNER = "owner.fake@test.com"; // stands in for ADMIN_EMAIL on the emulator
const SUPER = "super.admin@test.com";
const TEACHER = "teacher.one@test.com";

test.describe.configure({ mode: "serial" });
test.setTimeout(90000);

// Philippine date, n days from today.
const day = (n) => new Date(Date.now() + 8 * 3600e3 + n * 86400e3).toISOString().slice(0, 10);
const open = (browser, email, options) => openAsAdmin(browser, email, "Sample Person", { owner: OWNER, supers: [SUPER], options });

const card = (p) => p.locator("#planner-card");
const dayCard = (p, id) => p.locator(`.planner-day[data-day-id="${id}"]`);
const lesson = (id, week, n, date, over = {}) => ({ id, week, day: n, topic: `Sample topic ${id}`, competency: "", date, taught: false, ...over });
const plan = (sectionId, over = {}) => ({
  ownerEmail: OWNER, sectionId, term: "2", schoolYear: "2030-2031", termStart: "", termEnd: "",
  classDays: [], noClass: [], days: [], rev: 1, updatedAt: new Date(), ...over,
});
const klass = (key, subjectName, owner = OWNER) => ({
  [`subjects/${key}-sub`]: { name: subjectName, gradeLevel: "Grade 10", schoolYear: "2030-2031", term: "2", archived: false, ownerEmail: owner, ownerName: "Sample" },
  [`sections/${key}-sec`]: { subjectId: `${key}-sub`, sectionName: "Sample Section", ownerEmail: owner },
});
const post = (key, title, over = {}, owner = OWNER) => ({
  [`assignments/${key}-${title}`]: { sectionId: `${key}-sec`, subjectId: `${key}-sub`, ownerEmail: owner, title, lesson: "", createdAt: 1000, type: "material", ...over },
});

async function openClass(p, subject) {
  await p.waitForURL(/teacher\.html/);
  await p.locator("#subjects-list .card", { hasText: subject }).locator("[data-open]").click();
  await p.locator("#sections-list [data-open]").first().click();
  await expect(p.locator("#view-section")).toBeVisible();
}
const assignmentCount = async () => {
  const env = await testEnvironment();
  let n;
  await env.withSecurityRulesDisabled(async (ctx) => {
    const { getDocs, collection } = await import("firebase/firestore");
    n = (await getDocs(collection(ctx.firestore(), "assignments"))).size;
  });
  return n;
};

test.beforeAll(async () => {
  await resetData();
  await seedTeacher(TEACHER);
});

test("day cards: status, days behind, taught, escaping and a phone screen", async ({ browser }) => {
  await seedDocs({
    ...klass("cards", "E2E Cards"),
    ...post("cards", "Linked", { planDay: "d-linked" }),
    ...post("cards", "ByTopic", { lesson: "Week 2 Day 1" }),
    "lessonPlans/cards-sec": plan("cards-sec", { days: [
      lesson("d-late", 1, 1, day(-9)), lesson("d-linked", 1, 2, day(-8)),
      lesson("d-topic", 2, 1, day(-7)), lesson("d-next", 3, 1, day(30), { topic: "<img src=x onerror=alert(1)>" }),
    ] }),
  });
  const { ctx, p, errors, messages } = await open(browser, OWNER, { viewport: { width: 375, height: 740 } });
  await openClass(p, "E2E Cards");
  await expect(p.locator("#planner-behind")).toContainText("1 day behind");
  await expect(dayCard(p, "d-late")).toHaveAttribute("data-status", "behind");
  await expect(dayCard(p, "d-linked")).toHaveAttribute("data-status", "posted");
  await expect(dayCard(p, "d-topic")).toHaveAttribute("data-status", "posted");
  await expect(dayCard(p, "d-linked").locator("[data-planner-taught]")).toHaveCount(0);
  await p.locator("#planner-first-late").click();
  await expect(dayCard(p, "d-late")).toBeFocused();
  // Week 3 holds the next lesson, so it starts open; week 2 has nothing to do.
  await expect(p.locator('.planner-week[data-week="3"]')).toHaveAttribute("open", "");
  await expect(p.locator('.planner-week[data-week="2"]')).not.toHaveAttribute("open", "");
  await p.locator('.planner-week[data-week="2"] > summary').click();
  await expect(dayCard(p, "d-next").locator(".planner-topic")).toHaveText("<img src=x onerror=alert(1)>");
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

  await dayCard(p, "d-late").locator("[data-planner-taught]").click();
  await expect(p.locator("#planner-behind")).toContainText("on schedule");
  await expect(p.locator('.planner-week[data-week="3"]')).toHaveAttribute("open", "");
  await expect(p.locator('.planner-week[data-week="2"]')).toHaveAttribute("open", ""); // stays as left
  expect((await readDoc("lessonPlans/cards-sec")).rev).toBe(2);
  await p.reload();
  await expect(dayCard(p, "d-late")).toHaveAttribute("data-status", "taught");
  await p.locator('.planner-week[data-week="1"] > summary').click();
  await dayCard(p, "d-late").locator("[data-planner-taught]").click();
  await expect(p.locator("#planner-behind")).toContainText("1 day behind");

  await dayCard(p, "d-linked").locator("[data-planner-post]").click();
  await expect(p.locator("#assignment-view-title")).toHaveText("Linked");
  expect(messages).toEqual([]);
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

test("a second screen cannot overwrite a newer save", async ({ browser }) => {
  await seedDocs({
    ...klass("tabs", "E2E Tabs"),
    "lessonPlans/tabs-sec": plan("tabs-sec", { days: [lesson("t1", 1, 1, day(20)), lesson("t2", 1, 2, day(21))] }),
  });
  const a = await open(browser, OWNER);
  const b = await open(browser, OWNER);
  await openClass(a.p, "E2E Tabs");
  await openClass(b.p, "E2E Tabs");
  await expect(dayCard(a.p, "t2")).toBeVisible();
  await dayCard(b.p, "t1").locator("[data-planner-taught]").click();
  await expect(dayCard(b.p, "t1")).toHaveAttribute("data-status", "taught");
  await dayCard(a.p, "t2").locator("[data-planner-taught]").click();
  await expect(a.p.locator("#planner-message")).toContainText("changed on another screen");
  await expect(dayCard(a.p, "t1")).toHaveAttribute("data-status", "taught");
  expect((await readDoc("lessonPlans/tabs-sec")).days.map((d) => d.taught)).toEqual([true, false]);
  await a.ctx.close();
  await b.ctx.close();
});

test("nobody but the owner loads the planner or can read a plan", async ({ browser }) => {
  await seedDocs({
    ...klass("theirs", "E2E Theirs", TEACHER), ...post("theirs", "Note", {}, TEACHER),
    ...klass("admin", "E2E Admin", SUPER), ...post("admin", "Note", {}, SUPER),
  });
  const watch = async (email) => {
    const s = await open(browser, email);
    const asked = [];
    s.p.on("request", (r) => { if (/planner-ui\.js|planner-item\.js|review-ui\.js|agent-jobs\.js/.test(r.url())) asked.push(r.url()); });
    return { ...s, asked };
  };
  const check = async (s) => {
    await expect(s.p.locator("#assignments-list .assign-row").first()).toBeAttached();
    await expect(card(s.p)).toBeHidden();
    expect(s.asked).toEqual([]);
  };

  const teacher = await watch(TEACHER);
  await openClass(teacher.p, "E2E Theirs");
  await check(teacher);
  await teacher.ctx.close();

  const second = await watch(SUPER);
  await openClass(second.p, "E2E Admin");
  await check(second);
  await second.ctx.close();

  const owner = await watch(OWNER);
  await owner.p.waitForURL(/teacher\.html/);
  await owner.p.locator("#view-as-picker").selectOption(TEACHER);
  await openClass(owner.p, "E2E Theirs");
  await check(owner);
  await owner.p.reload(); // forgets "view as", reopens the same section
  await check(owner);
  await owner.ctx.close();

  const learner = await watch("learner.sample@test.com");
  await learner.p.waitForURL(/student\.html/);
  const uid = await learner.p.evaluate(async () => {
    const { auth } = await import("/js/firebase-config.js");
    await auth.authStateReady();
    return auth.currentUser.uid;
  });
  await seedDocs({ [`enrollments/theirs-sec_${uid}`]: {
    studentUID: uid, studentName: "Learner Sample", studentEmail: "learner.sample@test.com",
    subjectId: "theirs-sub", subjectName: "E2E Theirs", teacherName: "Sample", sectionId: "theirs-sec",
    sectionName: "Sample Section", ownerEmail: TEACHER, status: "approved", seen: true,
  } });
  await learner.p.reload();
  await expect(learner.p.locator('.outline-subject[data-subject="E2E Theirs"]')).toBeAttached();
  expect(learner.asked).toEqual([]);
  const code = await learner.p.evaluate(async () => {
    const { db } = await import("/js/firebase-config.js");
    const { doc, getDoc } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
    return getDoc(doc(db, "lessonPlans", "cards-sec")).then(() => "read", (e) => e.code);
  });
  expect(code).toBe("permission-denied");
  await learner.ctx.close();
});

test("before the rules are deployed the class still works", async ({ browser }) => {
  await seedDocs({ ...klass("early", "E2E Early"), ...post("early", "Note") });
  const { ctx, p, errors } = await open(browser, OWNER);
  await setTestRules({ supers: [OWNER, SUPER] }); // the planner owner is someone else
  await openClass(p, "E2E Early");
  await expect(card(p)).toContainText("The planner is not switched on yet.");
  await expect(p.locator("#assignments-list .assign-row")).toHaveCount(1);
  await p.locator("#view-section summary", { hasText: "Create" }).click();
  await p.locator("[data-create-type=material]").click();
  await p.fill("#assignment-title", "Still Works");
  await p.locator("#create-submit-btn").click();
  await expect(p.locator("#assignments-list .assign-row")).toHaveCount(2);
  expect(errors, errors.join(" | ")).toEqual([]);
  await setTestRules({ supers: [OWNER, SUPER], plannerOwner: OWNER });
  await ctx.close();
});

test("typed rows become dated cards, and No class moves them", async ({ browser }) => {
  // Classes Monday and Wednesday from 2030-07-01, a Monday.
  await seedDocs({ ...klass("type", "E2E Typed"), ...post("type", "Due", { lesson: "Week 1 Day 2", type: "assignment", dueDate: "2030-07-03", totalPoints: 10 }) });
  const posts = await assignmentCount();
  const { ctx, p, errors } = await open(browser, OWNER);
  await openClass(p, "E2E Typed");
  await expect(p.locator("#planner-empty")).toBeVisible();

  await p.locator("#planner-noclass").click();
  await expect(p.locator("#planner-noclass-dialog")).toContainText("Fill in the class schedule first.");
  await p.keyboard.press("Escape");
  await expect(p.locator("#planner-noclass")).toBeFocused();

  await p.locator("#planner-schedule").click();
  await expect(p.locator("#planner-term-start")).toHaveValue("");
  await expect(p.locator("[name=planner-weekday]:checked")).toHaveCount(0);
  await p.locator("#planner-schedule-dialog").getByLabel("Mon").check();
  await p.locator("#planner-schedule-dialog").getByLabel("Wed").check();
  await p.fill("#planner-term-start", "2030-07-01");
  await p.fill("#planner-term-end", "2030-06-01");
  await p.locator("#planner-schedule-save").click();
  await expect(p.locator("#planner-schedule-dialog")).toContainText("must be after the first day");
  await p.fill("#planner-term-end", "2030-09-30");
  await p.locator("#planner-schedule-save").click();
  await expect(p.locator("#planner-schedule-dialog")).toHaveCount(0);

  await p.locator("#planner-add").click();
  const row = (n) => p.locator(".planner-row").nth(n);
  await row(0).locator('[data-field="topic"]').fill("Made-up loops");
  await p.locator("#planner-row-add").click();
  await p.locator("#planner-rows-save").click();
  await expect(row(1).locator(".planner-error")).toHaveText("Type the topic.");
  await expect(row(0).locator('[data-field="topic"]')).toHaveValue("Made-up loops");
  await row(1).locator('[data-field="topic"]').fill("Made-up arrays");
  await p.locator("#planner-row-add").click();
  await row(2).locator('[data-field="week"]').fill("2");
  await row(2).locator('[data-field="day"]').fill("1");
  await row(2).locator('[data-field="topic"]').fill("Made-up files");
  await p.locator("#planner-rows-save").dblclick();
  await expect(p.locator(".planner-day")).toHaveCount(3);
  const saved = await readDoc("lessonPlans/type-sec");
  expect(saved.rev).toBe(2); // the schedule, then one save of the rows
  expect(saved.days.map((d) => d.date)).toEqual(["2030-07-01", "2030-07-03", "2030-07-08"]);

  await p.locator("#planner-noclass").click();
  await p.fill("#planner-noclass-date", "2030-07-03");
  await p.fill("#planner-noclass-reason", "Sample storm");
  await expect(p.locator("#planner-noclass-preview")).toContainText("2 lessons move.");
  await expect(p.locator("#planner-noclass-preview")).toContainText("Due (due 2030-07-03)");
  await p.locator("#planner-noclass-dialog [data-planner-close]").click();
  expect((await readDoc("lessonPlans/type-sec")).rev).toBe(2);
  await p.locator("#planner-noclass").click();
  await p.fill("#planner-noclass-date", "2030-07-03");
  await p.locator("#planner-noclass-confirm").click();
  await expect(p.locator("#planner-noclass-dialog")).toHaveCount(0);
  const moved = await readDoc("lessonPlans/type-sec");
  expect(moved.days.map((d) => d.date)).toEqual(["2030-07-01", "2030-07-08", "2030-07-10"]);
  expect(moved.noClass).toEqual([{ date: "2030-07-03", reason: "" }]);
  expect((await readDoc("assignments/type-Due")).dueDate).toBe("2030-07-03");

  // A two-week break, then a new lesson is dated after it.
  await p.locator("#planner-noclass").click();
  await p.fill("#planner-noclass-date", "2030-07-15");
  await p.fill("#planner-noclass-last", "2030-07-26");
  await p.locator("#planner-noclass-confirm").click();
  await expect(p.locator("#planner-noclass-dialog")).toHaveCount(0);
  await p.locator("#planner-add").click();
  await row(0).locator('[data-field="week"]').fill("3");
  await row(0).locator('[data-field="day"]').fill("1");
  await row(0).locator('[data-field="topic"]').fill("Made-up after the break");
  await p.locator("#planner-rows-save").click();
  await expect(p.locator(".planner-day")).toHaveCount(4);
  expect((await readDoc("lessonPlans/type-sec")).days.at(-1).date).toBe("2030-07-29");

  // Edit, and remove only a day with no posts.
  const days = (await readDoc("lessonPlans/type-sec")).days;
  await p.locator('.planner-week[data-week="1"]').evaluate((n) => { n.open = true; });
  await p.locator(`[data-planner-edit="${days[1].id}"]`).click();
  await p.locator("#planner-edit-remove").click();
  await expect(p.locator("#planner-edit-dialog")).toContainText("Change those posts first.");
  await p.fill("#planner-edit-topic", "Renamed sample");
  await p.locator("#planner-edit-save").click();
  await expect(dayCard(p, days[1].id).locator(".planner-topic")).toHaveText("Renamed sample");
  await expect(p.locator(`[data-planner-edit="${days[1].id}"]`)).toBeFocused();

  // Free a No class date: lessons stay where they are.
  await p.locator("#planner-noclass").click();
  const saved44 = await p.locator("#planner-noclass-dialog summary").boundingBox();
  expect(saved44.height).toBeGreaterThanOrEqual(44);
  await p.locator("#planner-noclass-dialog summary").click();
  await p.locator('[data-planner-unoff="2030-07-03"]').click();
  await expect(p.locator("#planner-noclass-dialog")).toHaveCount(0);
  expect((await readDoc("lessonPlans/type-sec")).noClass.map((n) => n.date)).not.toContain("2030-07-03");

  expect(await assignmentCount()).toBe(posts);
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

test("a post can be linked to a day, changed and cleared", async ({ browser }) => {
  await seedDocs({
    ...klass("link", "E2E Link"), ...klass("plain", "E2E Plain", TEACHER), ...post("plain", "Note", {}, TEACHER),
    "sections/link-sec": { subjectId: "link-sub", sectionName: "Sample Section", ownerEmail: OWNER, topics: ["Week 1 Day 3", "Week 2 Day 1"] },
    "lessonPlans/link-sec": plan("link-sec", { days: [lesson("day103", 1, 3, day(-5)), lesson("day201", 2, 1, day(20))] }),
  });
  const { ctx, p, errors } = await open(browser, OWNER);
  await openClass(p, "E2E Link");
  await expect(dayCard(p, "day103")).toHaveAttribute("data-status", "behind");
  await p.locator("#view-section summary", { hasText: "Create" }).click();
  await p.locator("[data-create-type=material]").click();
  await expect(p.locator("#assignment-plan-day")).toHaveValue("");
  await p.fill("#assignment-title", "Linked Note");
  await p.locator("#assignment-lesson").selectOption("Week 1 Day 3");
  await expect(p.locator("#assignment-plan-day")).toHaveValue("day103");
  await p.locator("#create-submit-btn").click();
  await expect(dayCard(p, "day103")).toHaveAttribute("data-status", "posted");
  const id = await p.locator("#assignments-list [data-open]").first().getAttribute("data-open");
  expect((await readDoc(`assignments/${id}`)).planDay).toBe("day103");

  const editDay = async (value) => {
    await p.locator(`#assignments-list [data-open="${id}"]`).click();
    await p.locator("#edit-assignment-form").evaluate((f) => { f.closest("details").open = true; });
    await p.locator("#edit-assignment-plan-day").selectOption(value);
    await p.locator("#edit-assignment-form button[type=submit]").click();
    await expect.poll(async () => (await readDoc(`assignments/${id}`)).planDay ?? "").toBe(value);
    await p.locator("#back-to-section").click();
  };
  await editDay("day201");
  await expect(dayCard(p, "day201")).toHaveAttribute("data-status", "posted");
  await editDay("");
  await expect(dayCard(p, "day201")).toHaveAttribute("data-status", "notmade");
  expect("planDay" in (await readDoc(`assignments/${id}`))).toBe(false);
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();

  const teacher = await open(browser, TEACHER);
  await openClass(teacher.p, "E2E Plain");
  await teacher.p.locator("#view-section summary", { hasText: "Create" }).click();
  await teacher.p.locator("[data-create-type=material]").click();
  await expect(teacher.p.locator("#assignment-plan-day")).toBeHidden();
  await teacher.p.fill("#assignment-title", "Theirs");
  await teacher.p.locator("#create-submit-btn").click();
  await expect(teacher.p.locator("#assignments-list .assign-row")).toHaveCount(2);
  const ids = await teacher.p.locator("#assignments-list [data-open]").evaluateAll((all) => all.map((n) => n.dataset.open));
  for (const one of ids) expect("planDay" in (await readDoc(`assignments/${one}`))).toBe(false);
  await teacher.ctx.close();
});

test("a chosen plan day is not carried to another class, and typed rows are not lost by accident", async ({ browser }) => {
  await seedDocs({
    ...klass("first", "E2E First"), "lessonPlans/first-sec": plan("first-sec", { days: [lesson("onlyfirst", 1, 1, day(5))] }),
    ...klass("other", "E2E Other"), "lessonPlans/other-sec": plan("other-sec", { days: [lesson("onlyother", 1, 1, day(5))] }),
  });
  const { ctx, p, errors, messages } = await open(browser, OWNER);
  await openClass(p, "E2E First");
  await expect(dayCard(p, "onlyfirst")).toBeVisible();
  await p.locator("#view-section summary", { hasText: "Create" }).click();
  await p.locator("[data-create-type=material]").click();
  await p.locator("#assignment-plan-day").selectOption("onlyfirst");
  await p.locator("#back-to-subject").click();
  await p.locator("#back-to-subjects").click();
  await openClass(p, "E2E Other");
  await expect(dayCard(p, "onlyother")).toBeVisible();
  await expect(p.locator("#assignment-plan-day")).toHaveValue("");
  await expect(p.locator("#assignment-plan-day option", { hasText: "Linked day" })).toHaveCount(0);

  await p.locator("#planner-add").click();
  await expect(p.locator('.planner-row [data-field="day"]')).toHaveValue("2");
  await p.locator('.planner-row [data-field="topic"]').fill("Half typed");
  await p.locator("#planner-add-back").click(); // the dialog handler accepts
  expect(messages.join(" | ")).toContain("Leave without saving");
  await expect(p.locator("#planner-add")).toBeFocused();
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

// The laptop helper is played by seedDocs, which writes with the rules off.
const jobsOf = async (sectionId) => {
  const env = await testEnvironment();
  let found;
  await env.withSecurityRulesDisabled(async (ctx) => {
    const { getDocs, collection } = await import("firebase/firestore");
    found = (await getDocs(collection(ctx.firestore(), "agentJobs"))).docs
      .map((d) => ({ id: d.id, ...d.data() })).filter((j) => j.sectionId === sectionId);
  });
  return found;
};
const awake = (ago = 0) => seedDocs({ [`agentStatus/${OWNER}`]: { lastSeen: new Date(Date.now() - ago), version: 1 } });
const bowFile = () => ({
  name: "sample.docx",
  mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  buffer: docxBuffer(table([["Week", "Topic", "Days"], ["1", "Made-up sample topics", "2"]])),
});
const row = (p, n) => p.locator("#planner-bow-rows .planner-row").nth(n);

test("a BOW goes to the laptop, and the day split is checked and saved", async ({ browser }) => {
  await seedDocs({ ...klass("bow", "E2E Bow"), "lessonPlans/bow-sec": plan("bow-sec", {
    termStart: "2030-07-01", classDays: [1, 3],
  }) });
  const { ctx, p, errors } = await open(browser, OWNER, { viewport: { width: 375, height: 740 } });
  await openClass(p, "E2E Bow");
  await p.locator("#planner-add").click();
  await p.locator("#planner-tab-bow").click();
  await expect(p.locator("#planner-bow")).toContainText("sent to Claude through your laptop");
  await p.locator("#planner-bow-send").click();
  await expect(p.locator("#planner-message")).toHaveText("Choose the file first.");
  await p.locator("#planner-tab-type").click();
  await expect(p.locator("#planner-message")).toHaveText("");
  await p.locator("#planner-tab-bow").click();
  await p.locator("#planner-bow-file").setInputFiles(bowFile());
  await p.locator("#planner-bow-send").dblclick();
  await expect(p.locator("#planner-job-text")).toHaveText("Laptop offline. It has not been seen yet.");
  await expect(p.locator("#planner-bow")).toBeFocused(); // keyboard users are not sent to the page top
  const sent = await jobsOf("bow-sec");
  expect(sent).toHaveLength(1);
  expect(sent[0].state).toBe("waiting");
  expect(sent[0].params.text).toContain("Made-up sample topics");
  const path = `agentJobs/${sent[0].id}`;

  await awake(20 * 60000);
  await expect(p.locator("#planner-job-text")).toContainText("Last seen");
  await awake();
  await expect(p.locator("#planner-job-text")).toHaveText("In line.");

  await p.locator("#planner-job-cancel").click();
  await expect(p.locator("#planner-bow-file")).toBeAttached();
  expect((await readDoc(path)).state).toBe("cancelled");
  await p.locator("#planner-bow-file").setInputFiles(bowFile());
  await p.locator("#planner-bow-send").click();
  await expect(p.locator("#planner-job-text")).toHaveText("In line.");
  const job = (await jobsOf("bow-sec")).find((j) => j.state === "waiting");
  const at = `agentJobs/${job.id}`;

  await seedDocs({ [at]: { state: "needs", reason: "Claude limit reached. Try again later." } });
  await expect(p.locator("#planner-job-text")).toHaveText("Needs you. Claude limit reached. Try again later.");
  await p.locator("#planner-job-retry").click();
  await expect(p.locator("#planner-job-text")).toHaveText("In line.");
  expect((await readDoc(at)).state).toBe("waiting");
  await seedDocs({ [at]: { state: "working" } });
  await expect(p.locator("#planner-job-text")).toContainText("Working.");
  await expect(p.locator("#planner-job-cancel")).toHaveCount(0);

  await seedDocs({ [at]: { state: "ready", preview: {
    warnings: ["Week numbers could not be checked against the file."],
    rows: [
      { week: 1, day: 1, topic: "<img src=x onerror=alert(1)>", competency: "", unread: false, fileDays: 3 },
      { week: 1, day: 2, topic: "", competency: "", unread: true, fileDays: 3 },
    ],
  } } });
  await expect(p.locator("#planner-bow")).toContainText("File says 3 days, plan has 2");
  await expect(p.locator("#planner-bow")).toContainText("Week numbers could not be checked against the file.");
  await expect(p.locator("#planner-bow")).toContainText("Could not read this from the file");
  await expect(row(p, 0).locator('[data-field="topic"]')).toHaveValue("<img src=x onerror=alert(1)>");
  await expect(row(p, 0).locator('[data-field="date"]')).toHaveValue("2030-07-01");
  await row(p, 0).locator('[data-field="topic"]').fill("Made-up loops");
  await awake(); // a change elsewhere must not wipe what was typed
  await p.locator("#planner-bow-save").click();
  await expect(row(p, 1).locator("span.planner-error")).toHaveText("Type the topic.");
  await expect(row(p, 1).locator('[data-field="topic"]')).toBeFocused();
  await expect(row(p, 0).locator('[data-field="topic"]')).toHaveValue("Made-up loops");
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await row(p, 1).locator("[data-planner-row-remove]").click();
  await p.locator("#planner-bow-save").click();
  await expect(p.locator(".planner-day")).toHaveCount(1);
  await expect(p.locator(".planner-day .planner-topic")).toHaveText("Made-up loops");
  expect((await readDoc(at)).state).toBe("done");
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

test("a day split saved on one screen cannot be saved again, and Back stops watching", async ({ browser }) => {
  const id = "A".repeat(20);
  await seedDocs({ ...klass("twice", "E2E Twice"), [`agentJobs/${id}`]: {
    ownerEmail: OWNER, uid: "u", type: "splitBow", sectionId: "twice-sec", state: "ready",
    params: { text: "x", fileName: "sample.docx" }, createdAt: new Date(), updatedAt: new Date(),
    preview: { warnings: [], rows: [{ week: 1, day: 1, topic: "Made-up files", competency: "", unread: false, fileDays: null }] },
  } });
  const a = await open(browser, OWNER);
  const b = await open(browser, OWNER);
  for (const s of [a, b]) {
    await openClass(s.p, "E2E Twice");
    await s.p.locator("#planner-add").click();
    await expect(s.p.locator("#planner-bow-rows .planner-row")).toHaveCount(1); // opens on the unfinished split
  }
  await a.p.locator("#planner-bow-save").click();
  await expect(a.p.locator(".planner-day")).toHaveCount(1);
  // b has not redrawn yet or has gone back to the file box; either way no second copy is made.
  await b.p.locator("#planner-bow-save").click({ timeout: 2000 }).catch(() => {});
  expect((await readDoc("lessonPlans/twice-sec")).rev).toBe(1);

  await a.p.locator("#planner-add").click();
  await a.p.locator("#planner-tab-bow").click();
  await expect(a.p.locator("#planner-bow-file")).toBeAttached();
  await a.p.locator("#planner-add-back").click();
  await seedDocs({ [`agentJobs/${"B".repeat(20)}`]: {
    ownerEmail: OWNER, uid: "u", type: "splitBow", sectionId: "twice-sec", state: "waiting",
    params: { text: "x", fileName: "s.docx" }, createdAt: new Date(), updatedAt: new Date(),
  } });
  await expect(a.p.locator(".planner-day")).toHaveCount(1); // the cards stay
  await expect(a.p.locator("#planner-job-text")).toHaveCount(0);
  expect(a.errors, a.errors.join(" | ")).toEqual([]);
  await a.ctx.close();
  await b.ctx.close();
});

// ---------- Create one item ----------
const seedCreate = (key, subject) => seedDocs({ ...klass(key, subject), [`lessonPlans/${key}-sec`]: plan(`${key}-sec`, {
  days: [lesson("day111", 1, 3, day(7))],
}) });
const PREVIEW = {
  title: "Module 1.3: <img src=x onerror=alert(1)>", section: "Sample Section", lesson: "Week 1 Day 3", points: 50, dueDate: "",
  instructions: "Read it.", rubric: "", warnings: [], chatName: "Sample chat", chatUrl: "https://www.messenger.com/t/1",
  message: "Sample message", keyFolder: "", files: [{ name: "sample.pdf", md5: "1", link: "https://drive.google.com/file/d/abc/view" }],
};
const item = (p) => p.locator("#planner-item");

test("Create makes one job, and Send approves the preview that was shown", async ({ browser }) => {
  await seedCreate("make", "E2E Make");
  await awake();
  let { ctx, p, errors } = await open(browser, OWNER, { viewport: { width: 375, height: 740 } });
  await openClass(p, "E2E Make");
  await p.locator('[data-planner-create="day111"]').click();
  await p.locator("#planner-item-kind").selectOption("performance");
  await p.locator("#planner-item-points").fill("2");
  await p.locator("#planner-item-create").click();
  await expect(p.locator("#planner-item-dialog .planner-dialog-message")).toContainText("at least 4");
  await p.locator("#planner-item-kind").selectOption("module");
  await p.locator("#planner-item-points").fill("50");
  await p.locator("#planner-item-create").dblclick();
  await expect(p.locator("#planner-item-text")).toHaveText("In line.");
  const made = await jobsOf("make-sec");
  expect(made).toHaveLength(1);
  expect(made[0]).toMatchObject({ type: "makeItem", dayId: "day111", state: "waiting", params: { kind: "module", taskType: "", points: 50 } });

  const at = `agentJobs/${made[0].id}`;
  await seedDocs({ [at]: { state: "ready", preview: PREVIEW, previewHash: "h1" } });
  await expect(item(p)).toContainText("Nothing is posted until you press Send");
  await expect(item(p)).toContainText("<img src=x onerror=alert(1)>");
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await p.locator("#planner-item-send").dblclick();
  await expect(p.locator("#planner-item-text")).toContainText("Send is in line.");
  expect(await readDoc(at)).toMatchObject({ state: "approved", approvedHash: "h1" });

  // A problem after sending began offers no Cancel.
  await seedDocs({ [at]: { state: "needs", reason: "The job stopped while sending. Try again.", sendStartedAt: new Date() } });
  await expect(p.locator("#planner-item-retry")).toBeVisible();
  await expect(p.locator("#planner-item-cancel")).toHaveCount(0);
  await p.locator("#planner-item-retry").click();
  await expect(p.locator("#planner-item-text")).toContainText("Send is in line.");

  // The chat buttons stay until he says he sent it, also after a reload.
  await seedDocs({ [at]: { state: "done", chatSent: false } });
  await expect(item(p)).toContainText("The chat message is not sent yet.");
  await ctx.close();
  const later = await open(browser, OWNER, { viewport: { width: 375, height: 740 } });
  p = later.p;
  await openClass(p, "E2E Make");
  await p.locator('[data-planner-create="day111"]').click();
  await expect(p.locator("#planner-item-message")).toHaveValue("Sample message");
  await expect(p.locator("#planner-item-chat")).toHaveAttribute("href", "https://www.messenger.com/t/1");
  await p.locator("#planner-item-sent").click();
  await expect(p.locator("#planner-item-create")).toBeVisible();
  expect((await readDoc(at)).chatSent).toBe(true);
  expect([...errors, ...later.errors], "page errors").toEqual([]);
  await later.ctx.close();
});

test("New version cancels the old job, and a bad chat address opens nothing", async ({ browser }) => {
  await seedCreate("again", "E2E Again");
  const id = "C".repeat(20);
  const job = (over) => ({
    ownerEmail: OWNER, uid: "u", type: "makeItem", sectionId: "again-sec", dayId: "day111", createdAt: new Date(), updatedAt: new Date(),
    params: { kind: "module", taskType: "", points: 50, dueDate: "", note: "" }, ...over,
  });
  await seedDocs({ [`agentJobs/${id}`]: job({ state: "ready", preview: PREVIEW, previewHash: "h1" }) });
  const { ctx, p, errors } = await open(browser, OWNER);
  await openClass(p, "E2E Again");
  await p.locator('[data-planner-create="day111"]').click();
  await p.locator("#planner-item-again").fill("Shorter, please");
  await p.locator("#planner-item-new").click();
  await expect(p.locator("#planner-item-text")).toBeVisible();
  const jobs = await jobsOf("again-sec");
  expect(jobs.find((j) => j.id === id).state).toBe("cancelled");
  const next = jobs.find((j) => j.id !== id);
  expect(next).toMatchObject({ state: "waiting", params: { note: "Shorter, please" } });

  await seedDocs({ [`agentJobs/${next.id}`]: job({ state: "done", chatSent: false, preview: { ...PREVIEW, chatUrl: "https://evil.example/x" } }) });
  await expect(p.locator("#planner-item-message")).toBeVisible();
  await expect(p.locator("#planner-item-chat")).toHaveCount(0);
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

test("Create on a phone shows its error, keeps keyboard focus, and offers the newest unsent message", async ({ browser }) => {
  await seedCreate("phone", "E2E Phone");
  await awake();
  const { ctx, p, errors } = await open(browser, OWNER, { viewport: { width: 375, height: 640 } });
  await openClass(p, "E2E Phone");
  await p.locator('[data-planner-create="day111"]').click();
  await expect(item(p)).toBeFocused();
  await p.locator("#planner-item-points").fill("");
  await p.locator("#planner-item-create").click();
  const message = p.locator("#planner-item-dialog .planner-dialog-message");
  await expect(message).toContainText("whole number");
  await expect(message).toBeInViewport();
  expect(await jobsOf("phone-sec")).toHaveLength(0);
  await p.locator("#planner-item-points").fill("50");
  await p.locator("#planner-item-create").click();
  await expect(p.locator("#planner-item-text")).toBeVisible();
  await expect(item(p)).toBeFocused();

  const [made] = await jobsOf("phone-sec");
  const posted = (text, at) => ({
    ownerEmail: OWNER, uid: "u", type: "makeItem", sectionId: "phone-sec", dayId: "day111", state: "done", chatSent: false,
    createdAt: new Date(at), updatedAt: new Date(at), params: {}, preview: { ...PREVIEW, message: text },
  });
  await seedDocs({
    [`agentJobs/${"0".repeat(20)}`]: posted("Older message", Date.now() - 86400e3),
    [`agentJobs/${made.id}`]: { state: "cancelled" },
    [`agentJobs/${"z".repeat(20)}`]: posted("Newest message", Date.now()),
  });
  await expect(p.locator("#planner-item-message")).toHaveValue("Newest message");
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

const checkId = (key) => key.padStart(20, "K");
const checkRow = (id, over = {}) => ({ id, activityId: "act1", name: `Sample Learner ${id}`, done: 8, total: 10, score: 40, max: 50, feedback: "Complete. All parts answered.", action: "publish", reason: "", note: "", locked: false, ...over });
const seedCheck = async (key, checkedAt = Date.now()) => {
  await seedDocs({
    ...klass(key, `E2E ${key}`),
    [`agentJobs/${checkId(key)}`]: {
      ownerEmail: OWNER, uid: "u", type: "checkAll", sectionId: `${key}-sec`, state: "ready", params: {},
      preview: { checkedAt }, previewHash: "hash1", createdAt: new Date(), updatedAt: new Date(),
    },
    [`agentReviews/${checkId(key)}`]: {
      ownerEmail: OWNER, sectionId: `${key}-sec`, checkedAt, rev: 1, updatedAt: new Date(),
      activities: [{ id: "act1", title: "Sample activity", totalPoints: 50 }],
      rows: [checkRow("r1", { name: "<img src=x onerror=window.pwned=1>" }), checkRow("r2", { action: "skip", score: null, reason: "Photo could not be read" })],
    },
  });
  return checkId(key);
};
const openCheck = async (browser, key, options) => {
  const s = await open(browser, OWNER, options);
  await openClass(s.p, `E2E ${key}`);
  await s.p.locator("#planner-check").click();
  return s;
};
const checkRowOf = (p, n) => p.locator("#planner-card [data-row]").nth(n);

test("Check all asks the laptop once", async ({ browser }) => {
  await seedDocs(klass("start", "E2E start"));
  await awake();
  const s = await openCheck(browser, "start");
  await s.p.locator("#review-start").dblclick();
  await expect(s.p.locator("#review-state")).toHaveText("In line.");
  expect((await jobsOf("start-sec")).map((j) => [j.type, j.state])).toEqual([["checkAll", "waiting"]]);
  await s.p.locator("#review-cancel").click();
  await expect(s.p.locator("#review-start")).toBeVisible();
  expect((await jobsOf("start-sec"))[0].state).toBe("cancelled");
  expect(s.errors, s.errors.join(" | ")).toEqual([]);
  await s.ctx.close();
});

test("the table is edited and published; an old screen cannot publish", async ({ browser }) => {
  const id = await seedCheck("table");
  await awake();
  const a = await openCheck(browser, "table", { viewport: { width: 375, height: 800 } });
  const b = await openCheck(browser, "table");
  await expect(checkRowOf(b.p, 0)).toBeVisible();
  await expect(checkRowOf(a.p, 0)).toContainText("<img src=x");
  expect(await a.p.evaluate(() => window.pwned)).toBeUndefined();
  expect(await a.p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // A score over the maximum says which row, beside the button.
  await checkRowOf(a.p, 0).locator('[data-field="score"]').fill("55");
  await checkRowOf(a.p, 0).locator('[data-field="score"]').press("Tab");
  await expect(a.p.locator("#review-fix")).toContainText("1 score to fix");
  await expect(a.p.locator("#review-publish")).toBeDisabled();
  await checkRowOf(a.p, 0).locator('[data-field="score"]').fill("40");
  await checkRowOf(a.p, 0).locator('[data-field="score"]').press("Tab");

  // A skipped row without a score cannot go out until one is typed.
  await checkRowOf(a.p, 1).locator('[data-field="action"]').selectOption("publish");
  await expect(a.p.locator("#review-publish")).toBeDisabled();
  await checkRowOf(a.p, 1).locator('[data-field="score"]').fill("0");
  await checkRowOf(a.p, 1).locator('[data-field="score"]').press("Tab");
  await expect(a.p.locator("#review-publish")).toHaveText("Publish 2 scores");
  await expect.poll(async () => (await readDoc(`agentReviews/${id}`)).rows[1].score).toBe(0);
  await expect(b.p.locator("#review-message")).toContainText("changed on another screen");
  await expect(checkRowOf(b.p, 1).locator('[data-field="score"]')).toHaveValue("0");

  // Typing is not wiped when the laptop says it is awake.
  await checkRowOf(a.p, 0).locator('[data-field="feedback"]').fill("Still typing");
  await awake();
  await a.p.waitForTimeout(1000);
  await expect(checkRowOf(a.p, 0).locator('[data-field="feedback"]')).toHaveValue("Still typing");

  await a.p.locator("#review-publish").click();
  await expect.poll(async () => (await readDoc(`agentJobs/${id}`)).state).toBe("approved");
  const job = await readDoc(`agentJobs/${id}`);
  const saved = await readDoc(`agentReviews/${id}`);
  expect([job.approvedHash, job.approvedReviewRev]).toEqual(["hash1", saved.rev]);
  expect(saved.rows[0].feedback).toBe("Still typing");
  await expect(b.p.locator("#review-publish")).toHaveCount(0);

  // The laptop finishes; the result and Undo appear, and Undo makes one job.
  await seedDocs({ [`agentJobs/${id}`]: { state: "done", undoable: true, result: { published: 2, changed: 0, skipped: 0 }, updatedAt: new Date() } });
  await expect(a.p.locator("#review-state")).toHaveText("Published 2. Skipped 0. Changed after the check, left pending: 0.");
  await a.p.locator("[data-undo]").dblclick();
  await expect.poll(async () => (await jobsOf("table-sec")).filter((j) => j.type === "undoPublish").map((j) => j.params.jobId)).toEqual([id]);
  expect([...a.errors, ...b.errors]).toEqual([]);
  await a.ctx.close();
  await b.ctx.close();
});

test("an old check cannot be published, and Cancel removes the table", async ({ browser }) => {
  const id = await seedCheck("old", Date.now() - 25 * 3600e3);
  await awake();
  const s = await openCheck(browser, "old");
  await expect(s.p.locator("#review-again")).toBeVisible();
  await expect(s.p.locator("#review-publish")).toHaveCount(0);
  await expect(checkRowOf(s.p, 0).locator('[data-field="score"]')).toBeDisabled();
  await s.p.locator("#review-cancel").click();
  await expect(s.p.locator("#review-start")).toBeVisible();
  expect((await readDoc(`agentJobs/${id}`)).state).toBe("cancelled");
  expect(await readDoc(`agentReviews/${id}`)).toBeUndefined();
  await s.p.locator("#review-back").click();
  await expect(s.p.locator("#planner-check")).toBeFocused();
  expect(s.errors, s.errors.join(" | ")).toEqual([]);
  await s.ctx.close();
});
