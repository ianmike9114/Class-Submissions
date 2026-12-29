// Lesson Planner flows against the LOCAL Firebase emulators (never
// production). Every name, date and topic here is made up.
import { test, expect } from "@playwright/test";
import { doc, getDoc } from "firebase/firestore";
import { resetData, seedTeacher, seedDocs, readDoc, setTestRules, openAsAdmin, testEnvironment } from "./helpers.js";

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
    s.p.on("request", (r) => { if (/planner-ui\.js|agent-jobs\.js/.test(r.url())) asked.push(r.url()); });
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
