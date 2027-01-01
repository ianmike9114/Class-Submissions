// End-to-end user flows against the LOCAL Firebase emulators (never
// production). Run with `npm run e2e:flows` - firebase emulators:exec starts
// Auth + Firestore for project demo-lms-e2e, then Playwright drives the real
// pages with ?emu=1 (js/firebase-config.js connects to the emulators only on
// localhost). Sign-in uses the Auth emulator's fake Google tokens.

import { test, expect } from "@playwright/test";
import { doc, setDoc, updateDoc, getDoc, collection, getDocs } from "firebase/firestore";
import { PROJECT, testEnvironment, seedTeacher, resetData, blockProduction, trackPageErrors, signIn, allowSuperAdminInRules, setTestRules, openAsAdmin, addSuperAdmin, seedDocs, readDoc } from "./helpers.js";

const TEACHER = "teacher.one@test.com";
const TEACHER2 = "teacher.two@test.com";
const STUDENT = "juan.student@test.com";
const SUPER = "super.admin@test.com"; // made up; exists only on the emulator

test.describe.configure({ mode: "serial" });
// Multi-page flows (two signed-in users, several screens) need more than
// Playwright's 30s default.
test.setTimeout(90000);

test.beforeAll(async () => {
  await resetData();
  await seedTeacher(TEACHER);
  await seedTeacher(TEACHER2);
});

test.beforeEach(async ({ page }) => {
  await blockProduction(page);
  page.on("dialog", (d) => { if (d.type() === "alert") console.log("[alert]", d.message()); d.accept(); });
  page.on("console", (m) => { if (m.type() === "error") console.log("[console]", m.text().slice(0, 200)); });
});

let joinCode = "";

test("teacher creates a subject, section and assignment", async ({ page }) => {
  const errors = trackPageErrors(page);
  await signIn(page, TEACHER, "Teacher One");
  await page.waitForURL(/teacher\.html/);

  await page.locator("#view-subjects summary", { hasText: "Add subject" }).click();
  await page.fill("#subject-name", "E2E Philosophy");
  await page.selectOption("#subject-grade", "Grade 12");
  await page.fill("#subject-year", "2026-2027");
  await page.locator("#add-subject-form button[type=submit]").click();
  await page.locator("#subjects-list [data-open]").first().click();

  await page.fill("#section-name", "Section E2E");
  await page.locator("#add-section-form button[type=submit]").click();
  const codeEl = page.locator("#sections-list code").first();
  await expect(codeEl).toHaveText(/\S+/);
  joinCode = (await codeEl.textContent()).trim();
  await page.locator("#sections-list [data-open]").first().click();

  await page.locator("#view-section summary", { hasText: "Create" }).click();
  await page.locator('[data-create-type="assignment"]').click();
  await page.fill("#assignment-title", "E2E Essay");
  await page.fill("#assignment-total-points", "10");
  await page.locator("#create-submit-btn").click();
  await expect(page.locator("#assignments-list")).toContainText("E2E Essay");

  // Header panels: only one open at a time, each fully inside the window.
  const notif = page.locator("#notif-dropdown");
  const photos = page.locator("#photos-dropdown");
  for (const [bell, open, shut] of [["#photos-bell", photos, notif], ["#notif-bell", notif, photos], ["#photos-bell", photos, notif]]) {
    await page.locator(bell).click();
    await expect(open).toBeVisible();
    await expect(shut).toBeHidden();
    const box = await open.boundingBox();
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width);
  }
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("student joins with the code and the teacher approves", async ({ page }) => {
  const errors = trackPageErrors(page);
  await signIn(page, STUDENT, "Juan Dela Cruz", `/index.html?code=${joinCode}`);
  await page.waitForURL(/student\.html/);
  await expect(page.locator("#waiting-approval")).toBeVisible({ timeout: 15000 });

  const tpage = await page.context().browser().newPage();
  await blockProduction(tpage);
  tpage.on("dialog", (d) => d.accept());
  await signIn(tpage, TEACHER, "Teacher One");
  await tpage.waitForURL(/teacher\.html/);
  await tpage.locator("#subjects-list [data-open]").first().click();
  await tpage.locator("#open-enrolled").click();
  await tpage.locator("[data-approve-enrollment]").first().click();
  await expect(tpage.locator("[data-approve-enrollment]")).toHaveCount(0);
  await tpage.close();
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("student submits, teacher grades, student sees the score", async ({ page }) => {
  const errors = trackPageErrors(page);
  await signIn(page, STUDENT, "Juan Dela Cruz");
  await page.waitForURL(/student\.html/);
  await page.locator('.outline-item[data-title="E2E Essay"]').first().click();
  const form = page.locator(".submit-form").first();
  await form.locator(".submission-link").fill("https://docs.google.com/document/d/e2eTestDoc/edit");
  await form.locator("button[type=submit]").click();
  await expect(page.locator("body")).toContainText(/submitted|pending|waiting/i);

  const tpage = await page.context().browser().newPage();
  await blockProduction(tpage);
  tpage.on("dialog", (d) => d.accept());
  await signIn(tpage, TEACHER, "Teacher One");
  await tpage.waitForURL(/teacher\.html/);
  await tpage.locator("#subjects-list [data-open]").first().click();
  await tpage.locator("#sections-list [data-open]").first().click();
  await tpage.locator("#assignments-list [data-open]").first().click();
  await tpage.locator("[data-review]").first().click();
  await tpage.locator('input[id^="score-"]').fill("9");
  await expect(tpage.locator("#notif-count")).toHaveText("1");
  await tpage.locator("[data-publish]").click();
  // Re-rendered from memory with the published score patched in, and the bell
  // drops locally - no re-read of the class (see subsMemo / resolvedLocally).
  await expect(tpage.locator("#submissions-list")).toContainText(/published/i);
  await expect(tpage.locator("#notif-count")).toBeHidden();
  // Home still renders with the cached structure + missing-work rollup.
  await tpage.locator("#go-home").click();
  await expect(tpage.locator("#subjects-list")).toContainText("E2E Philosophy");
  await tpage.close();

  await page.reload();
  // A subject whose work is all graded starts collapsed in the outline.
  const item = page.locator('.outline-item[data-title="E2E Essay"]').first();
  await page.locator(".outline-subject > summary").first().click();
  await item.click();
  await expect(page.locator("body")).toContainText("9 / 10");
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("student's cached assignment list picks up a teacher edit on reload", async ({ page }) => {
  const errors = trackPageErrors(page);
  await signIn(page, STUDENT, "Juan Dela Cruz");
  await page.waitForURL(/student\.html/);
  await expect(page.locator('.outline-item[data-title="E2E Essay"]').first()).toBeAttached();
  // The dashboard load stored this class's assignments in localStorage.
  expect(await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith("lms.asgCache.")))).toBe(true);

  const tpage = await page.context().browser().newPage();
  await blockProduction(tpage);
  tpage.on("dialog", (d) => d.accept());
  await signIn(tpage, TEACHER, "Teacher One");
  await tpage.waitForURL(/teacher\.html/);
  await tpage.locator("#subjects-list [data-open]").first().click();
  await tpage.locator("#sections-list [data-open]").first().click();
  await tpage.locator("#assignments-list [data-open]").first().click();
  await tpage.locator("#view-assignment summary", { hasText: "Edit assignment" }).click();
  await tpage.fill("#edit-assignment-title", "E2E Essay v2");
  await tpage.locator("#edit-assignment-form button[type=submit]").click();
  await expect(tpage.locator("#assignment-view-title")).toHaveText("E2E Essay v2");
  await tpage.close();

  // touchSection() bumped the section's assignmentsVersion, so the cache refetches.
  await page.reload();
  await expect(page.locator('.outline-item[data-title="E2E Essay v2"]').first()).toBeAttached();
  await expect(page.locator('.outline-item[data-title="E2E Essay"]')).toHaveCount(0);

  // Add + delete reach the warm cache too (per-assignment delta path).
  const t2 = await page.context().browser().newPage();
  await blockProduction(t2);
  t2.on("dialog", (d) => d.accept());
  await signIn(t2, TEACHER, "Teacher One");
  await t2.waitForURL(/teacher\.html/);
  await t2.locator("#subjects-list [data-open]").first().click();
  await t2.locator("#sections-list [data-open]").first().click();
  await t2.locator("#view-section summary", { hasText: "Create" }).click();
  await t2.locator('[data-create-type="assignment"]').click();
  await t2.fill("#assignment-title", "E2E Temp");
  await t2.fill("#assignment-total-points", "5");
  await t2.locator("#create-submit-btn").click();
  await expect(t2.locator("#assignments-list")).toContainText("E2E Temp");
  await page.reload();
  await expect(page.locator('.outline-item[data-title="E2E Temp"]').first()).toBeAttached();
  await expect(page.locator('.outline-item[data-title="E2E Essay v2"]').first()).toBeAttached();

  const tempRow = t2.locator(".assign-row", { hasText: "E2E Temp" }).first();
  await tempRow.locator("details.menu > summary").click();
  t2.removeAllListeners("dialog");
  t2.on("dialog", (d) => (d.type() === "prompt" ? d.accept("E2E Temp") : d.accept()));
  await tempRow.locator("[data-delete-assignment]").click();
  await expect(t2.locator("#assignments-list")).not.toContainText("E2E Temp");
  await t2.close();
  await page.reload();
  await expect(page.locator('.outline-item[data-title="E2E Essay v2"]').first()).toBeAttached();
  await expect(page.locator('.outline-item[data-title="E2E Temp"]')).toHaveCount(0);
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("an open student page shows new work live, without a reload", async ({ page }) => {
  const errors = trackPageErrors(page);
  await signIn(page, STUDENT, "Juan Dela Cruz");
  await page.waitForURL(/student\.html/);
  await expect(page.locator('.outline-item[data-title="E2E Essay v2"]').first()).toBeAttached();

  // Teacher posts while the student's page stays open (no reload, no Refresh).
  const t = await page.context().browser().newPage();
  await blockProduction(t);
  t.on("dialog", (d) => (d.type() === "prompt" ? d.accept("E2E Live") : d.accept()));
  await signIn(t, TEACHER, "Teacher One");
  await t.waitForURL(/teacher\.html/);
  await t.locator("#subjects-list [data-open]").first().click();
  await t.locator("#sections-list [data-open]").first().click();
  await t.locator("#view-section summary", { hasText: "Create" }).click();
  await t.locator('[data-create-type="assignment"]').click();
  await t.fill("#assignment-title", "E2E Live");
  await t.fill("#assignment-total-points", "5");
  await t.locator("#create-submit-btn").click();
  await expect(t.locator("#assignments-list")).toContainText("E2E Live");

  // watchSections() sees the bumped assignmentsVersion and refreshes by itself.
  await expect(page.locator('.outline-item[data-title="E2E Live"]').first()).toBeAttached({ timeout: 15000 });

  // Student mid-typing: a new post shows the notice instead of re-rendering.
  await page.locator('.outline-item[data-title="E2E Live"]').first().click();
  const form = page.locator('.card[data-title="E2E Live"] .submit-form').first();
  await form.locator(".submission-link").fill("https://docs.google.com/document/d/typing/edit");
  const row = t.locator(".assign-row", { hasText: "E2E Live" }).first();
  await row.locator("details.menu > summary").click();
  await row.locator("[data-delete-assignment]").click();
  await expect(t.locator("#assignments-list")).not.toContainText("E2E Live");
  await t.close();
  await expect(page.locator("#new-work-notice")).toBeVisible({ timeout: 15000 });
  await expect(form.locator(".submission-link")).toHaveValue("https://docs.google.com/document/d/typing/edit");
  await page.locator("#new-work-show").click();
  await expect(page.locator('.outline-item[data-title="E2E Live"]')).toHaveCount(0);
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("quiz with a question bank:student gets 5 of 6, teacher sees score out of 5", async ({ page }) => {
  const errors = trackPageErrors(page);
  const tpage = await page.context().browser().newPage();
  await blockProduction(tpage);
  tpage.on("dialog", (d) => d.accept());
  await signIn(tpage, TEACHER, "Teacher One");
  await tpage.waitForURL(/teacher\.html/);
  await tpage.locator("#subjects-list [data-open]").first().click();
  await tpage.locator("#sections-list [data-open]").first().click();
  await tpage.locator("#view-section summary", { hasText: "Create" }).click();
  await tpage.locator('[data-create-type="quiz"]').click();
  await tpage.fill("#assignment-title", "E2E Quiz");
  const builder = tpage.locator("#assignment-quiz-builder");
  for (let i = 0; i < 6; i++) {
    await builder.locator(".qb-add").click();
    const item = builder.locator(".qb-item").nth(i);
    await item.locator("select.qb-type").selectOption("tf");
    await builder.locator(".qb-item").nth(i).locator('textarea[data-f="prompt"]').fill(`Statement number ${i + 1} is true.`);
  }
  await builder.locator(".qb-draw").selectOption("5");
  await tpage.locator("#create-submit-btn").click();
  await expect(tpage.locator("#assignments-list")).toContainText("E2E Quiz");

  await signIn(page, STUDENT, "Juan Dela Cruz");
  await page.waitForURL(/student\.html/);
  await page.locator("#tab-quizzes").click();
  await page.locator("[data-start-quiz]").first().click();
  await expect(page.locator(".quiz-progress-text")).toHaveText("Item 1 of 5");
  // Full-screen gate (browsers that support element full screen).
  const gate = page.locator(".quiz-fs-gate");
  if (await gate.isVisible()) {
    await gate.locator(".quiz-fs-btn").click();
    await expect(gate).toBeHidden();
  }
  for (let i = 0; i < 5; i++) {
    await page.locator('.quiz-choice[data-val="true"]').click();
    await page.locator(".quiz-next").click();
  }
  await expect(page.locator(".quiz-overlay")).toHaveCount(0, { timeout: 15000 });

  await tpage.close();
  const rpage = await page.context().browser().newPage();
  await blockProduction(rpage);
  await signIn(rpage, TEACHER, "Teacher One");
  await rpage.waitForURL(/teacher\.html/);
  await rpage.locator("#subjects-list [data-open]").first().click();
  await rpage.locator("#sections-list [data-open]").first().click();
  await rpage.locator('#assignments-list [data-open]', { hasText: /results/i }).first().click();
  await expect(rpage.locator("#submissions-list")).toContainText("/ 5");
  await rpage.close();
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("a submission made on one device shows on the student's other device", async ({ page }) => {
  const errors = trackPageErrors(page);
  // Teacher adds a second assignment.
  const tpage = await page.context().browser().newPage();
  await blockProduction(tpage);
  tpage.on("dialog", (d) => d.accept());
  await signIn(tpage, TEACHER, "Teacher One");
  await tpage.waitForURL(/teacher\.html/);
  await tpage.locator("#subjects-list [data-open]").first().click();
  await tpage.locator("#sections-list [data-open]").first().click();
  await tpage.locator("#view-section summary", { hasText: "Create" }).click();
  await tpage.locator('[data-create-type="assignment"]').click();
  await tpage.fill("#assignment-title", "E2E Essay 2");
  await tpage.fill("#assignment-total-points", "10");
  await tpage.locator("#create-submit-btn").click();
  await expect(tpage.locator("#assignments-list")).toContainText("E2E Essay 2");
  await tpage.close();

  // "Phone" (this page) and "PC" (another browser context) both load - warm caches.
  await signIn(page, STUDENT, "Juan Dela Cruz");
  await page.waitForURL(/student\.html/);
  const pc = await page.context().browser().newPage();
  await blockProduction(pc);
  pc.on("dialog", (d) => d.accept());
  await signIn(pc, STUDENT, "Juan Dela Cruz");
  await pc.waitForURL(/student\.html/);
  await expect(pc.locator('.outline-item[data-title="E2E Essay 2"]').first()).toBeAttached();
  await expect(pc.locator('.outline-item[data-title="E2E Essay 2"]').first()).not.toContainText("Submitted");

  // Submit on the "phone".
  await page.locator('.outline-item[data-title="E2E Essay 2"]').first().click();
  const form = page.locator('.card[data-title="E2E Essay 2"] .submit-form').first();
  await form.locator(".submission-link").fill("https://docs.google.com/document/d/e2eSecondDoc/edit");
  await form.locator("button[type=submit]").click();
  await expect(page.locator('.outline-item[data-title="E2E Essay 2"]').first()).toContainText("Submitted");

  // The "PC" picks it up on reload via enrollment.subsVersion.
  await pc.reload();
  await expect(pc.locator('.outline-item[data-title="E2E Essay 2"]').first()).toContainText("Submitted");
  await pc.close();
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("quiz builder spreads multiple-choice answers over A-D", async ({ page }) => {
  const errors = trackPageErrors(page);
  await signIn(page, TEACHER, "Teacher One");
  await page.waitForURL(/teacher\.html/);
  await page.locator("#subjects-list [data-open]").first().click();
  await page.locator("#sections-list [data-open]").first().click();
  await page.locator("#view-section summary", { hasText: "Create" }).click();
  await page.locator('[data-create-type="quiz"]').click();
  const builder = page.locator("#assignment-quiz-builder");
  for (let i = 0; i < 8; i++) {
    await builder.locator(".qb-add").click();
    const item = builder.locator(".qb-item").nth(i);
    await item.locator('textarea[data-f="prompt"]').fill(`Question ${i + 1}?`);
    for (const [c, text] of ["right", "wrong one", "wrong two", "wrong three"].entries()) {
      await item.locator(`input[data-f="choice"][data-c="${c}"]`).fill(text);
    }
    await item.locator('input[data-f="mc-answer"][value="0"]').check();
  }
  await expect(builder.locator(".qb-pattern-warn")).toContainText("8 of 8");
  await builder.locator(".qb-spread").click();
  await expect(builder.locator(".qb-pattern-warn")).toBeHidden();
  const picked = await builder.locator(".qb-item").evaluateAll((items) => items.map((li) => {
    const ans = li.querySelector('input[data-f="mc-answer"]:checked').value;
    return { ans, text: li.querySelector(`input[data-f="choice"][data-c="${ans}"]`).value };
  }));
  expect(new Set(picked.map((p) => p.ans)).size).toBeGreaterThan(1);
  expect(picked.every((p) => p.text === "right")).toBe(true);
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("return for revision lowers the max by 10 (late-resubmission penalty)", async ({ page }) => {
  const errors = trackPageErrors(page);
  const openEssay2 = async (tp) => {
    await tp.locator("#subjects-list [data-open]").first().click();
    await tp.locator("#sections-list [data-open]").first().click();
    await tp.locator("#assignments-list .assign-row", { hasText: "E2E Essay 2" }).locator("[data-open]").click();
    await tp.locator("[data-review]").first().click();
  };
  // Teacher returns the pending "E2E Essay 2" (10 pts) -> max becomes 0.
  const tpage = await page.context().browser().newPage();
  await blockProduction(tpage);
  const alerts = [];
  tpage.on("dialog", (d) => { alerts.push(d.message()); d.accept(); });
  await signIn(tpage, TEACHER, "Teacher One");
  await tpage.waitForURL(/teacher\.html/);
  await openEssay2(tpage);
  await tpage.locator('input[id^="score-"]').fill("5");
  await tpage.locator("[data-return]").click();
  await expect(tpage.locator("#submissions-list")).toContainText(/returned/i);
  expect(alerts.join(" ")).toContain("now 0 of 10");

  // Student sees the new max, has no Remove button, and resubmits.
  await signIn(page, STUDENT, "Juan Dela Cruz");
  await page.waitForURL(/student\.html/);
  const essay2 = page.locator('.outline-item[data-title="E2E Essay 2"]').first();
  await expect(essay2).toBeAttached();
  // Outline dropdowns can start collapsed - open them all.
  await page.evaluate(() => document.querySelectorAll("#course-outline details").forEach((d) => { d.open = true; }));
  await essay2.click();
  const card = page.locator('.card[data-title="E2E Essay 2"]').first();
  await expect(card.locator("[data-cap-note]")).toContainText("max score is now 0 / 10");
  await expect(card.locator("[data-remove-submission]")).toHaveCount(0);
  await card.locator("[data-edit-submission]").click();
  const edit = card.locator("[data-edit-container]");
  await edit.locator(".submission-link").fill("https://docs.google.com/document/d/e2eFixedDoc/edit");
  await edit.locator("button[type=submit]").click();
  await expect(page.locator('.outline-item[data-title="E2E Essay 2"]').first()).toContainText("Submitted");

  // Teacher (fresh tab): 9 is over the new max and is refused; 0 publishes.
  await tpage.close();
  const t2 = await page.context().browser().newPage();
  await blockProduction(t2);
  alerts.length = 0;
  t2.on("dialog", (d) => { alerts.push(d.message()); d.accept(); });
  await signIn(t2, TEACHER, "Teacher One");
  await t2.waitForURL(/teacher\.html/);
  await openEssay2(t2);
  await expect(t2.locator("[data-cap-note]")).toContainText("Max 0 of 10");
  await t2.locator('input[id^="score-"]').fill("9");
  await t2.locator("[data-publish]").click();
  await expect.poll(() => alerts.join(" ")).toContain("between 0 and 0");
  await t2.locator('input[id^="score-"]').fill("0");
  await t2.locator("[data-publish]").click();
  await expect(t2.locator("#submissions-list")).toContainText(/published/i);
  await t2.close();
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("Android app without Play Services signs in with a pasted email link", async ({ browser }) => {
  // The app's WebView user agent carries ClassSubmissionsApp/ (isLmsApp()).
  // No Capacitor here, so the native Google picker fails - like a phone
  // without Google Play Services - and the email-link panel must open.
  const ctx = await browser.newContext({ userAgent: "Mozilla/5.0 (Linux; Android 13) Chrome/120 Mobile ClassSubmissionsApp/1" });
  const page = await ctx.newPage();
  await blockProduction(page);
  const errors = trackPageErrors(page);
  const email = "app.student@test.com";
  await page.goto("/index.html?emu=1");
  await page.locator("#app-google-signin").click();
  await expect(page.locator("#app-email-link")).toBeVisible();
  await page.locator("#app-email-input").fill(email);
  await page.locator("#app-email-send").click();
  await expect(page.locator("#app-email-status")).toContainText("Link sent");
  const res = await fetch("http://127.0.0.1:9099/emulator/v1/projects/demo-lms-e2e/oobCodes");
  const link = (await res.json()).oobCodes.filter((c) => c.email === email && c.requestType === "EMAIL_SIGNIN").pop().oobLink;
  await expect(page.locator("#app-step2")).toBeVisible();
  // Pasting a real link signs in on its own (no extra tap).
  await page.locator("#app-link-paste").fill(link);
  await page.waitForURL(/student\.html/);
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

test("another teacher can't see the first teacher's subject", async ({ page }) => {
  await signIn(page, TEACHER2, "Teacher Two");
  await page.waitForURL(/teacher\.html/);
  await page.waitForTimeout(2000);
  await expect(page.locator("#subjects-list")).not.toContainText("E2E Philosophy");
});

test("photo submission: ZIP download, then Free up space archives graded photos", async ({ page }) => {
  const errors = trackPageErrors(page);
  const openAll = (p) => p.evaluate(() => document.querySelectorAll("#course-outline details").forEach((d) => { d.open = true; }));

  // Teacher creates a document-type assignment.
  const tpage = await page.context().browser().newPage();
  const terrors = trackPageErrors(tpage);
  await blockProduction(tpage);
  tpage.on("dialog", (d) => (d.type() === "prompt" ? d.accept("E2E Photos") : d.accept()));
  await signIn(tpage, TEACHER, "Teacher One");
  await tpage.waitForURL(/teacher\.html/);
  await tpage.locator("#subjects-list [data-open]").first().click();
  await tpage.locator("#sections-list [data-open]").first().click();
  await tpage.locator("#view-section summary", { hasText: "Create" }).click();
  await tpage.locator('[data-create-type="assignment"]').click();
  await tpage.fill("#assignment-title", "E2E Photos");
  await tpage.selectOption("#assignment-filetype", "document");
  await tpage.fill("#assignment-total-points", "10");
  await tpage.locator("#create-submit-btn").click();
  await expect(tpage.locator("#assignments-list")).toContainText("E2E Photos");

  // Student adds two real photos and submits.
  await signIn(page, STUDENT, "Juan Dela Cruz");
  await page.waitForURL(/student\.html/);
  await page.locator('.outline-item[data-title="E2E Photos"]').first().waitFor({ state: "attached" });
  await openAll(page);
  await page.locator('.outline-item[data-title="E2E Photos"]').first().click();
  const form = page.locator('.card[data-title="E2E Photos"] .submit-form').first();
  const makePng = (color) => page.evaluate(async (color) => {
    const c = document.createElement("canvas");
    c.width = 240; c.height = 180;
    const g = c.getContext("2d");
    g.fillStyle = color; g.fillRect(0, 0, 240, 180);
    g.fillStyle = "#fff"; g.font = "28px sans-serif"; g.fillText("E2E " + color, 20, 100);
    const blob = await new Promise((r) => c.toBlob(r, "image/png"));
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }, color);
  const files = [];
  for (const [i, color] of ["#c0392b", "#2980b9"].entries()) {
    files.push({ name: `page${i + 1}.png`, mimeType: "image/png", buffer: Buffer.from(await makePng(color)) });
  }
  const input = form.locator('input[type=file][data-assignment]').first();
  await input.setInputFiles(files[0]);
  await expect(form.locator(".photo-thumb")).toHaveCount(1, { timeout: 20000 });
  await input.setInputFiles(files[1]);
  await expect(form.locator(".photo-thumb")).toHaveCount(2, { timeout: 20000 });
  for (const src of await form.locator(".photo-thumb img").evaluateAll((imgs) => imgs.map((i) => i.src))) {
    expect(src.length).toBeLessThanOrEqual(48000);
  }
  await form.locator("button[type=submit]").click();
  await expect(page.locator('.outline-item[data-title="E2E Photos"]').first()).toContainText("Submitted", { timeout: 20000 });

  // Teacher opens the assignment: Photo submissions card, Free up space disabled.
  await tpage.locator("#go-home").click();
  await tpage.locator("#subjects-list [data-open]").first().click();
  await tpage.locator("#sections-list [data-open]").first().click();
  await tpage.locator("#assignments-list .assign-row", { hasText: "E2E Photos" }).locator("[data-open]").click();
  const details = tpage.locator("details", { has: tpage.locator("#download-all-photos") });
  await expect(tpage.locator("summary", { hasText: "Photo submissions" })).toBeVisible({ timeout: 20000 });
  await tpage.locator("summary", { hasText: "Photo submissions" }).click();
  await expect(tpage.locator("#free-up-space")).toBeDisabled();

  // Grade + publish.
  await tpage.locator("[data-review]").first().click();
  await tpage.locator('input[id^="score-"]').fill("8");
  await tpage.locator("[data-publish]").click();
  await expect(tpage.locator("#submissions-list")).toContainText(/published/i);

  // Download the ZIP (JSZip comes from a CDN).
  if (!(await tpage.locator("#download-all-photos").isVisible())) {
    await tpage.locator("summary", { hasText: "Photo submissions" }).click();
  }
  const [download] = await Promise.all([
    tpage.waitForEvent("download", { timeout: 30000 }),
    tpage.locator("#download-all-photos").click(),
  ]);
  expect(download.suggestedFilename()).toContain("E2E Photos");
  await expect(tpage.locator("#free-up-space")).toBeEnabled();

  // Free up space (type the assignment title at the prompt).
  await tpage.locator("#free-up-space").click();
  await expect(tpage.locator("#submissions-list")).toContainText("Photos archived", { timeout: 20000 });
  await expect(tpage.locator("#submissions-list")).toContainText(/8\s*\/\s*10|published/i);
  await tpage.close();

  // Student sees the archive note and the score.
  await page.reload();
  await page.locator('.outline-item[data-title="E2E Photos"]').first().waitFor({ state: "attached" });
  await openAll(page);
  await page.locator('.outline-item[data-title="E2E Photos"]').first().click();
  await expect(page.locator('.card[data-title="E2E Photos"]').first()).toContainText("Photos archived by teacher (2 pages)");
  await expect(page.locator("body")).toContainText("8 / 10");
  expect(errors, errors.join(" | ")).toEqual([]);
  expect(terrors, terrors.join(" | ")).toEqual([]);
});

test("code lab: C# run, web preview and project submit on a phone", async ({ page, browser }) => {
  const errors = trackPageErrors(page);
  await signIn(page, TEACHER, "Teacher One");
  await page.waitForURL(/teacher\.html/);
  await page.locator("#subjects-list [data-open]").first().click();
  await page.locator("#sections-list [data-open]").first().click();

  const addAssignment = async (title, filetype, lang, starter, instructions) => {
    await page.locator("#email-class-prompt [data-close]").click({ timeout: 1000 }).catch(() => {});
    const createBox = page.locator("#view-section details:has(> summary:has-text('Create'))");
    const summary = createBox.locator("> summary");
    if (!(await createBox.evaluate((d) => d.open))) await summary.click();
    await page.locator('[data-create-type="assignment"]').click();
    await page.fill("#assignment-title", title);
    await page.fill("#assignment-total-points", "10");
    await page.selectOption("#assignment-filetype", filetype);
    if (instructions) await page.fill("#assignment-instructions", instructions);
    if (lang) {
      await page.selectOption("#assignment-codelang", lang);
      await page.fill("#assignment-starter", starter);
    }
    await page.locator("#create-submit-btn").click();
    await expect(page.locator("#assignments-list")).toContainText(title);
  };
  await addAssignment("E2E CSharp", "code", "csharp",
    'using System;\nclass Program { static void Main() { Console.WriteLine("Hi " + Console.ReadLine()); } }');
  await addAssignment("E2E Web", "code", "web", "<h1 id='t'>Hello</h1><script>console.log('ready')</script>",
    "1. Add a <form><textarea> to the page.\n2. Show a heading.");
  await addAssignment("E2E Project", "project");

  const phone = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const sp = await phone.newPage();
  const perrors = trackPageErrors(sp);
  await blockProduction(sp);
  // Wandbox is external: stub it so the test is offline and deterministic.
  await sp.route("https://wandbox.org/**", (r) => r.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ status: "0", program_output: "Hi Ana\n" }),
  }));
  await signIn(sp, STUDENT, "Juan Student");
  await sp.waitForURL(/student\.html/);
  // Student cards stay hidden in outline mode until an outline item is clicked.
  const openItem = async (title) => {
    const item = sp.locator(`.outline-item[data-title="${title}"]`).first();
    await item.waitFor({ state: "attached" });
    await sp.evaluate(() => document.querySelectorAll("#course-outline, #course-outline details").forEach((d) => { d.open = true; }));
    await item.click();
  };

  await openItem("E2E CSharp");
  const cs = sp.locator(".submit-form", { has: sp.locator(".submission-code") }).filter({ hasText: "C#" }).first();
  await expect(cs.locator(".submission-code")).toHaveValue(/class Program/);
  // Submitting the untouched starter is refused with a friendly alert.
  let starterAlert = "";
  sp.once("dialog", (d) => { starterAlert = d.message(); d.accept(); });
  await cs.locator('button[type="submit"]').click();
  await expect.poll(() => starterAlert).toContain("change the starter");
  await cs.locator(".submission-code").fill('using System;\nclass Program { static void Main() { Console.WriteLine("Hi " + Console.ReadLine() + "!"); } }');
  await cs.locator(".submission-stdin").fill("Ana");
  await cs.locator(".submission-run").click();
  await expect(cs.locator(".code-output")).toHaveText("Hi Ana");
  await cs.locator('button[type="submit"]').click();
  await expect(sp.locator('.outline-item[data-title="E2E CSharp"]').first()).toContainText("Submitted");

  await openItem("E2E Web");
  // Bank-style instructions with literal tags must show as text, not break the card.
  const webCard = sp.locator('.card[data-title="E2E Web"]').first();
  await expect(webCard.locator(".instructions-text")).toContainText("<form><textarea>");
  const web = webCard.locator(".submit-form").first();
  await expect(web).toBeVisible();
  await web.locator(".submission-run").click();
  const frame = web.frameLocator("iframe.web-preview");
  await expect(frame.locator("#t")).toHaveText("Hello");
  await expect(web.locator(".web-console")).toContainText("ready");

  await openItem("E2E Project");
  const proj = sp.locator(".submit-form").filter({ has: sp.locator(".submission-demo") }).first();
  await proj.locator(".submission-link").fill("https://github.com/juan/mvc-app");
  await proj.locator(".submission-demo").fill("https://youtu.be/dQw4w9WgXcQ");
  await proj.locator('button[type="submit"]').click();
  await expect(sp.locator('.outline-item[data-title="E2E Project"]').first()).toContainText("Submitted");
  await openItem("E2E Project");
  const projCard = sp.locator('.card[data-title="E2E Project"]').first();
  await expect(projCard).toContainText("Submitted, pending review");
  await expect(projCard.locator('iframe.submission-preview[src*="youtube"]').first()).toBeAttached();
  await phone.close();
  expect(errors, errors.join(" | ")).toEqual([]);
  expect(perrors, perrors.join(" | ")).toEqual([]);
});

test("activity bank fills the assignment form", async ({ page }) => {
  await signIn(page, TEACHER, "Teacher One");
  await page.waitForURL(/teacher\.html/);
  await page.locator("#subjects-list [data-open]").first().click();
  await page.locator("#sections-list [data-open]").first().click();
  await page.locator("#view-section summary", { hasText: "Create" }).click();
  await page.locator('[data-create-type="assignment"]').click();
  await page.locator("#bank-picker summary").click();
  await page.selectOption("#bank-subject", "dotnet");
  await page.selectOption("#bank-week", "6");
  await page.selectOption("#bank-activity", "net-w6-02");
  await page.locator("#bank-use").click();
  await expect(page.locator("#assignment-title")).toHaveValue("Decision Engine: C# Logic Builder");
  await expect(page.locator("#assignment-filetype")).toHaveValue("code");
  await expect(page.locator("#assignment-codelang")).toHaveValue("csharp");
  await expect(page.locator("#assignment-starter")).toHaveValue(/static void Main/);
  await expect(page.locator("#assignment-total-points")).toHaveValue("10");
});

test("Open in the To-do box switches from the Quizzes tab to the Assignments tab", async ({ page }) => {
  const errors = trackPageErrors(page);
  const t = await page.context().browser().newPage();
  await blockProduction(t);
  t.on("dialog", (d) => d.accept());
  await signIn(t, TEACHER, "Teacher One");
  await t.waitForURL(/teacher\.html/);
  await t.locator("#subjects-list [data-open]").first().click();
  await t.locator("#sections-list [data-open]").first().click();
  await t.locator("#view-section summary", { hasText: "Create" }).click();
  await t.locator('[data-create-type="assignment"]').click();
  await t.fill("#assignment-title", "E2E Tab Test");
  await t.fill("#assignment-total-points", "5");
  await t.locator("#create-submit-btn").click();
  await expect(t.locator("#assignments-list")).toContainText("E2E Tab Test");
  await t.close();

  await signIn(page, STUDENT, "Juan Dela Cruz");
  await page.waitForURL(/student\.html/);
  await page.evaluate(() => localStorage.setItem("studentTab", "quizzes"));
  await page.reload();
  await expect(page.locator("#assignments-panel")).toBeHidden();

  const jump = page.locator(".attn-card", { hasText: "E2E Tab Test" }).locator("[data-attn-jump]");
  const id = await jump.getAttribute("data-attn-jump");
  await jump.click();
  await expect(page.locator("#assignments-panel")).toBeVisible();
  await expect(page.locator("#tab-assignments")).toHaveAttribute("aria-selected", "true");
  const card = page.locator(`#assignments-list [data-assignment-id="${id}"]`);
  await expect(card).toHaveClass(/is-open/);
  await expect(card).toBeVisible();
  expect(errors, errors.join(" | ")).toEqual([]);
});

// Regression (Nov 2026): with two LMS tabs open, every page load made Firebase
// move the saved session from localStorage to IndexedDB and back (getAuth()'s
// default store + setPersistence(local)). The brief localStorage delete reached
// the OTHER tab as "signed out", so its guardPage() bounced to the login page,
// and the two tabs kept knocking each other out. One fixed store stops it.
test("a second open tab does not knock the first tab back to the login page", async ({ page }) => {
  const errors = trackPageErrors(page);
  await signIn(page, STUDENT, "Juan Dela Cruz");
  await page.waitForURL(/student\.html/);
  await expect(page.locator("#sign-out")).toBeVisible();
  const hitLogin = [];
  page.on("framenavigated", (f) => { if (f === page.mainFrame() && /index\.html/.test(f.url())) hitLogin.push(f.url()); });

  const tab2 = await page.context().newPage();
  await blockProduction(tab2);
  for (let i = 0; i < 3; i++) {
    await tab2.goto("/student.html?emu=1");
    await expect(tab2.locator("#sign-out")).toBeVisible();
  }
  await page.waitForTimeout(1500);
  expect(hitLogin, "first tab was sent to the login page").toEqual([]);
  await expect(page).toHaveURL(/student\.html/);
  await page.reload();
  await expect(page).toHaveURL(/student\.html/);
  await tab2.close();
  expect(errors, errors.join(" | ")).toEqual([]);
});

test("a page error on student.html reaches the super admin's Error inbox only", async ({ page, browser }) => {
  await signIn(page, STUDENT, "Juan Dela Cruz");
  await page.waitForURL(/student\.html/);
  await expect(page.locator("#sign-out")).toBeVisible();
  await page.evaluate(() => { setTimeout(() => { throw new Error("E2E inbox boom <b>x</b>"); }); });
  await page.waitForTimeout(1500);

  await allowSuperAdminInRules(SUPER);
  const open = async (email, name) => {
    const ctx = await browser.newContext({ serviceWorkers: "block" });
    const p = await ctx.newPage();
    await blockProduction(p);
    await addSuperAdmin(p, SUPER);
    p.on("dialog", (d) => d.accept());
    await signIn(p, email, name);
    await p.waitForURL(/teacher\.html/);
    await expect(p.locator("#role-badge")).toHaveText(/Admin|Teacher/);
    await p.locator("#toggle-settings").click();
    await expect(p.locator("#settings-panel")).toBeVisible();
    return { ctx, p };
  };

  const admin = await open(SUPER, "Admin Fake");
  await admin.p.locator("#error-inbox > summary").click();
  const row = admin.p.locator(".error-row", { hasText: "E2E inbox boom" });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("<b>x</b>"); // shown as text, never as markup
  await expect(row).toContainText("student");
  await expect(row).toContainText(STUDENT);
  await row.locator("summary").click();
  await expect(row.locator("pre")).toBeVisible();
  await admin.p.locator("#error-inbox-clear").click();
  await expect(admin.p.locator(".error-row")).toHaveCount(0);
  await expect(admin.p.locator("#error-inbox-list")).toContainText("No errors");
  await admin.ctx.close();

  const teacher = await open(TEACHER, "Teacher One");
  await expect(teacher.p.locator("#error-inbox")).toBeHidden();
  await teacher.ctx.close();
});

test("a caught load failure on student.html reaches the super admin's Error inbox", async ({ browser }) => {
  // Service workers blocked so the route below really serves student.js.
  const open = async (email, name, prepare) => {
    const ctx = await browser.newContext({ serviceWorkers: "block" });
    const p = await ctx.newPage();
    await blockProduction(p);
    await prepare?.(p);
    await signIn(p, email, name);
    return { ctx, p };
  };

  // The real student.js, with its dashboard load made to fail like a used-up quota.
  const student = await open(STUDENT, "Juan Dela Cruz", (p) => p.route("**/js/student.js*", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const start = "async function loadEverything() {";
    expect(source).toContain(start);
    await route.fulfill({ response, body: source.replace(start, `${start} if (!window.e2eFixed) throw Object.assign(new Error("E2E load quota"), { code: "resource-exhausted" });`) });
  }));
  await student.p.waitForURL(/student\.html/);
  await expect(student.p.locator("#conn-error")).toContainText("The system is very busy right now.");
  // A retry that fails again must not add a second report.
  await student.p.locator("#conn-error button").click();
  await expect(student.p.locator("#conn-error button")).toBeEnabled();
  await expect.poll(() => student.p.evaluate(() => localStorage.getItem("lms.loadErrors"))).toBe("[]");
  // Once the cause is gone, Try again loads and removes the card.
  await student.p.evaluate(() => { window.e2eFixed = true; });
  await student.p.locator("#conn-error button").click();
  await expect(student.p.locator("#conn-error")).toHaveCount(0);
  // The same for the header Refresh button.
  await student.p.evaluate(() => { window.e2eFixed = false; });
  await student.p.locator("#refresh-data").click();
  await expect(student.p.locator("#conn-error")).toBeVisible();
  await student.p.evaluate(() => { window.e2eFixed = true; });
  await student.p.locator("#refresh-data").click();
  await expect(student.p.locator("#conn-error")).toHaveCount(0);
  await student.ctx.close();

  await allowSuperAdminInRules(SUPER);
  const admin = await open(SUPER, "Admin Fake", (p) => addSuperAdmin(p, SUPER));
  await admin.p.waitForURL(/teacher\.html/);
  await expect(admin.p.locator("#role-badge")).toHaveText(/Admin/);
  await admin.p.locator("#toggle-settings").click();
  await admin.p.locator("#error-inbox > summary").click();
  const row = admin.p.locator(".error-row", { hasText: "E2E load quota" });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Dashboard load failed [resource-exhausted]: E2E load quota");
  await expect(row).toContainText(STUDENT);
  await admin.ctx.close();
});

test("a caught load failure on teacher.html reaches the super admin's Error inbox", async ({ browser }) => {
  // Service workers blocked so the route below really serves teacher.js.
  const open = async (email, name, prepare) => {
    const ctx = await browser.newContext({ serviceWorkers: "block" });
    const p = await ctx.newPage();
    await blockProduction(p);
    await prepare?.(p);
    await signIn(p, email, name);
    return { ctx, p };
  };

  const teacher = await open(TEACHER, "Teacher One", (p) => p.route("**/js/teacher.js*", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const start = "async function loadSubjects() {";
    expect(source).toContain(start);
    await route.fulfill({ response, body: source.replace(start, `${start} throw Object.assign(new Error("E2E teacher quota"), { code: "resource-exhausted" });`) });
  }));
  await teacher.p.waitForURL(/teacher\.html/);
  await expect(teacher.p.locator("#conn-error")).toContainText("The system is very busy right now.");
  await expect.poll(() => teacher.p.evaluate(() => localStorage.getItem("lms.loadErrors"))).toBe("[]");
  await teacher.ctx.close();

  await allowSuperAdminInRules(SUPER);
  const admin = await open(SUPER, "Admin Fake", (p) => addSuperAdmin(p, SUPER));
  await admin.p.waitForURL(/teacher\.html/);
  await expect(admin.p.locator("#role-badge")).toHaveText(/Admin/);
  await admin.p.locator("#toggle-settings").click();
  await admin.p.locator("#error-inbox > summary").click();
  const row = admin.p.locator(".error-row", { hasText: "E2E teacher quota" });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Dashboard load failed [resource-exhausted]: E2E teacher quota");
  await expect(row).toContainText(TEACHER);
  await admin.ctx.close();
});

// Database failures injected into the real page scripts, switched on by name
// with window.e2eFail, so each path's own catch is what gets exercised.
const failWith = (name) =>
  `if (window.e2eFail === "${name}") throw Object.assign(new Error("E2E ${name} down"), { code: "resource-exhausted" });`;

async function reported(text) {
  const env = await testEnvironment();
  let count = 0;
  await env.withSecurityRulesDisabled(async (c) => {
    const snap = await getDocs(collection(c.firestore(), "clientErrors"));
    count = snap.docs.filter((d) => d.data().message.includes(`]: ${text}`)).length;
  });
  return count;
}

async function openPatched(browser, file, patches) {
  const ctx = await browser.newContext({ serviceWorkers: "block" });
  const p = await ctx.newPage();
  await blockProduction(p);
  await p.route(`**/js/${file}.js*`, async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    for (const [find, replacement] of patches) {
      expect(body).toContain(find);
      body = body.replace(find, replacement);
    }
    await route.fulfill({ response, body });
  });
  return { ctx, p };
}

const teacherPatches = [
  ["async function loadSubjects() {", `async function loadSubjects() { ${failWith("subjects")} ${failWith("home")}`],
  ["async function openSubject(subjectId) {", `async function openSubject(subjectId) { ${failWith("subject")}`],
  ["snap = await withTimeout(getDocs(q), 15000,", `${failWith("sections")} snap = await withTimeout(getDocs(q), 15000,`],
  ["const data = await getNotifications(opts);", `${failWith("bell")} const data = await getNotifications(opts);`],
];

async function openTeacher(browser) {
  const t = await openPatched(browser, "teacher", teacherPatches);
  await signIn(t.p, TEACHER, "Teacher One");
  await t.p.waitForURL(/teacher\.html/);
  await expect(t.p.locator("#subjects-list [data-open]").first()).toBeVisible();
  const set = (name) => t.p.evaluate((n) => { window.e2eFail = n; }, name);
  const refresh = async () => {
    await t.p.locator("#refresh-data").click();
    await expect(t.p.locator("#refresh-data")).toBeEnabled();
  };
  return { ...t, set, refresh, banner: t.p.locator("#conn-error") };
}

test("a sign-in whose account check fails is recorded", async ({ browser }) => {
  const t = await openPatched(browser, "auth", [
    ["const cachedRole = getCachedRole(user.email);", "const cachedRole = null;"],
    ["role = cachedRole ||", `throw Object.assign(new Error("E2E account down"), { code: "resource-exhausted" }); role = cachedRole ||`],
  ]);
  await signIn(t.p, TEACHER, "Teacher One");
  await t.p.waitForURL(/teacher\.html/);
  await expect(t.p.getByText("Could not load your account (check your internet).")).toBeVisible();
  await expect(t.p.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect.poll(() => reported("E2E account down")).toBe(1);
  await t.ctx.close();
});

test("a failed teacher Refresh is shown and recorded, and clears on the next good one", async ({ browser }) => {
  const t = await openTeacher(browser);
  // The bell alone failing stays quiet.
  await t.set("bell");
  await t.refresh();
  await expect(t.banner).toHaveCount(0);

  await t.set("subjects");
  await t.refresh();
  await expect(t.banner).toContainText("The system is very busy right now.");
  await expect.poll(() => reported("E2E subjects down")).toBe(1);
  await t.set("");
  await t.refresh();
  await expect(t.banner).toHaveCount(0);

  // The section list catches its own error: the Refresh must not look successful.
  await t.p.locator("#subjects-list [data-open]").first().click();
  await expect(t.p.locator("#sections-list [data-open]").first()).toBeVisible();
  await t.set("sections");
  await t.refresh();
  await expect(t.banner).toBeVisible();
  await expect.poll(() => reported("E2E sections down")).toBe(1);
  await t.set("");
  await t.refresh();
  await expect(t.banner).toHaveCount(0);
  await t.ctx.close();
});

test("teacher navigation: a database failure is recorded, a deleted saved subject stays quiet", async ({ browser }) => {
  const t = await openTeacher(browser);
  await t.set("home");
  await t.p.locator("#go-home").click();
  await expect(t.banner).toBeVisible();
  await expect.poll(() => reported("E2E home down")).toBe(1);
  await t.set("");
  await t.refresh();
  await expect(t.banner).toHaveCount(0);

  // Restoring the saved subject fails: stay on it, say so, record it.
  await t.p.locator("#subjects-list [data-open]").first().click();
  await expect(t.p.locator("#view-subject")).toBeVisible();
  await t.set("subject");
  await t.refresh();
  await expect(t.banner).toBeVisible();
  await expect(t.p.locator("#view-subject")).toBeVisible();
  await expect.poll(() => reported("E2E subject down")).toBe(1);
  await t.set("");
  await t.refresh();
  await expect(t.banner).toHaveCount(0);

  await t.p.evaluate(() => sessionStorage.setItem("teacherNavState",
    JSON.stringify({ view: "view-subject", subjectId: "no-such-subject" })));
  await t.refresh();
  await expect(t.p.locator("#view-subjects")).toBeVisible();
  await expect(t.banner).toHaveCount(0);
  await t.ctx.close();
});

test("tapping Home or Refresh before the sign-in check finishes raises no false banner", async ({ browser }) => {
  const t = await openPatched(browser, "teacher", [
    ["currentUser = user;", "await new Promise((done) => { window.e2eSignedIn = done; }); currentUser = user;"],
  ]);
  await signIn(t.p, TEACHER, "Teacher One");
  await t.p.waitForURL(/teacher\.html/);
  await t.p.waitForFunction(() => !!window.e2eSignedIn);
  await t.p.locator("#go-home").click();
  await t.p.locator("#refresh-data").click();
  await t.p.waitForTimeout(1500);
  await expect(t.p.locator("#conn-error")).toHaveCount(0);
  await t.p.evaluate(() => window.e2eSignedIn());
  await expect(t.p.locator("#subjects-list [data-open]").first()).toBeVisible();
  await expect(t.p.locator("#conn-error")).toHaveCount(0);
  await t.ctx.close();
});

test("a load failure queued while the database is unreachable is sent late, once, and only for its own user", async ({ browser }) => {
  const OTHER = "other.student@test.com";
  const ctx = await browser.newContext({ serviceWorkers: "block" });
  const p = await ctx.newPage();
  await blockProduction(p);
  let databaseDown = false;
  await p.route("http://127.0.0.1:8080/**", (route) => (databaseDown ? route.abort() : route.continue()));

  const env = await testEnvironment();
  const inbox = async (text) => {
    let found = [];
    await env.withSecurityRulesDisabled(async (c) => {
      const snap = await getDocs(collection(c.firestore(), "clientErrors"));
      found = snap.docs.map((d) => d.data()).filter((d) => d.message.includes(text));
    });
    return found;
  };
  const queue = () => p.evaluate(() => JSON.parse(localStorage.getItem("lms.loadErrors") || "[]"));
  const failWhileDown = async (text) => {
    databaseDown = true;
    await p.evaluate((text) => window.dispatchEvent(new CustomEvent("lms:load-error", { detail: Object.assign(new Error(text), { code: "unavailable" }) })), text);
    await expect.poll(async () => (await queue()).length).toBe(1);
    await p.waitForTimeout(3000);
    expect(await inbox(text)).toEqual([]);
    expect(await queue()).toHaveLength(1);
    await p.goto("about:blank"); // drops the write still pending in this page
    databaseDown = false;
  };
  const ready = async () => {
    await p.waitForURL(/student\.html/);
    await expect(p.locator("#sign-out")).toBeVisible();
  };

  await signIn(p, STUDENT, "Juan Dela Cruz");
  await ready();

  await failWhileDown("E2E queued first");
  await p.goto("/student.html?emu=1");
  await ready();
  await expect.poll(async () => (await inbox("E2E queued first")).length).toBe(1);
  expect((await inbox("E2E queued first"))[0].message).toContain("sent late): E2E queued first");
  await expect.poll(queue).toEqual([]);
  await p.reload();
  await ready();
  await p.waitForTimeout(3000);
  expect(await inbox("E2E queued first")).toHaveLength(1);

  await failWhileDown("E2E queued third");
  await p.route("**/js/error-report.js*", (route) => route.abort()); // no flush while we sign out
  await p.goto("/student.html?emu=1");
  await ready();
  await p.locator("#sign-out").click();
  await p.waitForURL(/index\.html|\/$/);
  await p.unroute("**/js/error-report.js*");
  await signIn(p, OTHER, "Other Student");
  await ready();
  await p.reload();
  await ready();
  await p.waitForTimeout(3000);
  expect(await inbox("E2E queued third")).toEqual([]);
  expect(await queue()).toHaveLength(1);

  await p.locator("#sign-out").click();
  await p.waitForURL(/index\.html|\/$/);
  await signIn(p, STUDENT, "Juan Dela Cruz");
  await ready();
  await expect.poll(async () => (await inbox("E2E queued third")).length).toBe(1);
  expect((await inbox("E2E queued third"))[0]).toMatchObject({ email: STUDENT });
  await ctx.close();
});

test("old random-id enrollment and a slow phone clock: submit, quiz, and graded work cannot be removed", async ({ page }) => {
  const errors = trackPageErrors(page);
  const email = "old.student@test.com";
  await signIn(page, email, "Old Student");
  await page.waitForURL(/student\.html/);
  const uid = await page.evaluate(async () => { const { auth } = await import("/js/firebase-config.js"); await auth.authStateReady(); return auth.currentUser.uid; });
  const env = await testEnvironment();
  const admin = (fn) => env.withSecurityRulesDisabled((ctx) => fn(ctx.firestore()));
  await admin(async (db) => {
    const owned = { ownerEmail: TEACHER };
    await setDoc(doc(db, "subjects", "oldSubj"), { ...owned, name: "Old Subject" });
    await setDoc(doc(db, "sections", "oldSec"), { ...owned, subjectId: "oldSubj", sectionName: "Old Section" });
    // Enrolled before the sectionId_uid id existed.
    await setDoc(doc(db, "enrollments", "randomOldEnrollment"), {
      ...owned, studentUID: uid, studentEmail: email, studentName: "Old Student",
      sectionId: "oldSec", sectionName: "Old Section", subjectName: "Old Subject",
    });
    const base = { ...owned, sectionId: "oldSec", subjectId: "oldSubj", type: "assignment", totalPoints: 10, dueDate: "2099-01-31", createdAt: 1 };
    await setDoc(doc(db, "assignments", "oldEssay"), { ...base, title: "Old Essay", allowedFileTypes: "document" });
    await setDoc(doc(db, "assignments", "oldQuiz"), {
      ...base, title: "Old Quiz", allowedFileTypes: "quiz", totalPoints: 1,
      quiz: { secondsPerItem: 60, questions: [{ id: "q1", type: "tf", prompt: "This is true." }] },
    });
  });
  await page.addInitScript(() => { const real = Date.now.bind(Date); Date.now = () => real() - 2 * 3600 * 1000; });

  await page.reload();
  const openEssay = async () => {
    const item = page.locator('.outline-item[data-title="Old Essay"]').first();
    await item.waitFor({ state: "attached" });
    await page.evaluate(() => document.querySelectorAll("#course-outline, #course-outline details").forEach((d) => { d.open = true; }));
    await item.click();
    return page.locator('.card[data-title="Old Essay"]').first();
  };
  let card = await openEssay();
  await card.locator(".submission-link").fill("https://docs.google.com/document/d/oldDoc/edit");
  await card.locator('.submit-form button[type="submit"]').click();
  await expect(page.locator('.outline-item[data-title="Old Essay"]').first()).toContainText("Submitted");

  await page.locator("#tab-quizzes").click();
  await page.locator("[data-start-quiz]").first().click();
  const gate = page.locator(".quiz-fs-gate");
  await expect(page.locator(".quiz-progress-text")).toHaveText("Item 1 of 1");
  if (await gate.isVisible()) {
    await gate.locator(".quiz-fs-btn").click();
    await expect(gate).toBeHidden();
  }
  await page.locator('.quiz-choice[data-val="true"]').click();
  await page.locator(".quiz-next").click();
  await expect(page.locator(".quiz-overlay")).toHaveCount(0, { timeout: 15000 });
  await admin(async (db) => {
    const quiz = await getDoc(doc(db, "submissions", `oldQuiz_${uid}`));
    expect(quiz.data().enrollmentId).toBe("randomOldEnrollment");
    // A graded record that is pending again (re-graded after a redo).
    await updateDoc(doc(db, "submissions", `oldEssay_${uid}`), { finalGrade: { score: 8 }, status: "pending" });
    await updateDoc(doc(db, "enrollments", "randomOldEnrollment"), { subsVersion: 1 });
  });

  await page.reload();
  await page.locator("#tab-assignments").click();
  card = await openEssay();
  await expect(card.locator("[data-edit-submission]")).toBeVisible();
  await expect(card.locator("[data-remove-submission]")).toHaveCount(0);
  await card.locator("[data-edit-submission]").click();
  const edit = card.locator("[data-edit-container]");
  await edit.locator(".submission-link").fill("https://docs.google.com/document/d/oldDocFixed/edit");
  await edit.locator('button[type="submit"]').click();
  await expect.poll(async () => {
    let link = "";
    await admin(async (db) => { link = (await getDoc(doc(db, "submissions", `oldEssay_${uid}`))).data().link; });
    return link;
  }).toContain("oldDocFixed");
  expect(errors, errors.join(" | ")).toEqual([]);
});

// ---------- automatic Week > Day order (sections/{id}.autoOrder) ----------
const OWNER = "owner.fake@test.com"; // stands in for ADMIN_EMAIL on the emulator
const SECTION = "sections/order-sec";
const post = (title, lesson, createdAt, extra = {}) => ({
  sectionId: "order-sec", ownerEmail: OWNER, title, lesson, createdAt, type: "material", ...extra,
});

const openAs = (browser, email, name, options = {}) =>
  openAsAdmin(browser, email, name, { owner: OWNER, supers: [SUPER], options });

async function openSectionPage(p, subject) {
  await p.waitForURL(/teacher\.html/);
  await p.locator("#subjects-list .card", { hasText: subject }).locator("[data-open]").click();
  await p.locator("#sections-list [data-open]").first().click();
  await expect(p.locator("#assignments-list .assign-row").first()).toBeAttached();
}

const openTopics = (p) => p.locator("#view-section summary", { hasText: "Topics" }).click();
const groupNames = (p) => p.locator("#assignments-list .assign-group-name");
const topicNames = (p) => p.locator("#topics-panel .topic-name");

test("automatic order: the teacher page sorts topics and posts, and unticking restores it", async ({ browser }) => {
  await seedDocs({
    "subjects/order-sub": { name: "E2E Order", gradeLevel: "Grade 10", schoolYear: "2026-2027", term: "Term 2", archived: false, ownerEmail: OWNER, ownerName: "Owner Fake" },
    [SECTION]: { subjectId: "order-sub", sectionName: "Order Section", ownerEmail: OWNER, topics: ["Week 2 Day 1", "Week 10", "Week 1 Day 3"] },
    "assignments/order-a": post("Post A", "Week 2 Day 1", 1000),
    "assignments/order-b": post("Post B", "Week 10", 2000),
    "assignments/order-c": post("Post C", "Week 1 Day 3", 3000),
  });
  const { ctx, p, errors } = await openAs(browser, OWNER, "Owner Fake");
  await openSectionPage(p, "E2E Order");
  const newestFirst = ["Week 1 Day 3", "Week 10", "Week 2 Day 1"];
  const byWeek = ["Week 1 Day 3", "Week 2 Day 1", "Week 10"];
  await expect(groupNames(p)).toHaveText(newestFirst);
  await openTopics(p);
  await expect(topicNames(p)).toHaveText(["Week 2 Day 1", "Week 10", "Week 1 Day 3"]);
  await expect(p.locator("#topics-panel [data-topic-up]")).toHaveCount(3);

  await p.locator("#auto-order").check();
  await expect(groupNames(p)).toHaveText(byWeek);
  await expect(topicNames(p)).toHaveText(byWeek);
  await expect(p.locator("#topics-panel [data-topic-up], #topics-panel [data-topic-down]")).toHaveCount(0);
  await expect(p.locator("#topics-panel [data-topic-rename]")).toHaveCount(3);
  await expect(p.locator("#topics-hint")).toContainText("by week, then day");
  await expect.poll(async () => (await readDoc(SECTION)).autoOrder).toBe(true);
  expect((await readDoc(SECTION)).topics).toEqual(["Week 2 Day 1", "Week 10", "Week 1 Day 3"]);
  await expect(p.locator("#assignments-list .assign-row")).toHaveCount(3);

  // The group with the newest post opens, wherever it sorts.
  await seedDocs({ "assignments/order-d": post("Post D", "Week 2 Day 1", 4000) });
  await p.reload(); // the page restores the open section by itself
  await expect(groupNames(p)).toHaveText(byWeek);
  await expect(p.locator("#assignments-list details.assign-group[open] .assign-group-name")).toHaveText(["Week 2 Day 1"]);

  await openTopics(p);
  await expect(p.locator("#auto-order")).toBeChecked();
  await p.locator("#auto-order").uncheck();
  await expect(groupNames(p)).toHaveText(["Week 2 Day 1", "Week 1 Day 3", "Week 10"]); // newest first again
  await expect(topicNames(p)).toHaveText(["Week 2 Day 1", "Week 10", "Week 1 Day 3"]);
  await expect(p.locator("#assignments-list .assign-row")).toHaveCount(4);
  await expect.poll(async () => (await readDoc(SECTION)).autoOrder).toBe(false);
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

test("topic edits keep what another writer added after the page opened", async ({ browser }) => {
  await seedDocs({ [SECTION]: { autoOrder: false, topics: ["Week 2 Day 1", "Week 10", "Week 1 Day 3"] } });
  const { ctx, p, errors, answers } = await openAs(browser, OWNER, "Owner Fake");
  await openSectionPage(p, "E2E Order");
  await openTopics(p);
  await expect(topicNames(p)).toHaveCount(3);

  await seedDocs({ [SECTION]: { topics: ["Week 2 Day 1", "Week 10", "Week 1 Day 3", "Agent Topic"] } });
  await p.fill("#new-topic-name", "Week 11");
  await p.locator("#add-topic-form button[type=submit]").click();
  await expect(topicNames(p)).toHaveText(["Week 2 Day 1", "Week 10", "Week 1 Day 3", "Agent Topic", "Week 11"]);
  expect((await readDoc(SECTION)).topics).toEqual(["Week 2 Day 1", "Week 10", "Week 1 Day 3", "Agent Topic", "Week 11"]);

  await seedDocs({ [SECTION]: { topics: ["Week 2 Day 1", "Week 10", "Week 1 Day 3", "Agent Topic", "Week 11", "Late Topic"] } });
  answers.push("Week 12");
  await p.locator(".topic-row", { hasText: "Week 10" }).locator("[data-topic-rename]").click();
  await expect(topicNames(p)).toHaveText(["Week 2 Day 1", "Week 12", "Week 1 Day 3", "Agent Topic", "Week 11", "Late Topic"]);
  await expect.poll(async () => (await readDoc("assignments/order-b")).lesson).toBe("Week 12");

  await p.locator(".topic-row", { hasText: "Week 11" }).locator("[data-topic-del]").click();
  await expect(topicNames(p)).toHaveText(["Week 2 Day 1", "Week 12", "Week 1 Day 3", "Agent Topic", "Late Topic"]);
  await p.locator(".topic-row", { hasText: "Late Topic" }).locator("[data-topic-up]").click();
  await expect(topicNames(p)).toHaveText(["Week 2 Day 1", "Week 12", "Week 1 Day 3", "Late Topic", "Agent Topic"]);
  expect((await readDoc(SECTION)).topics).toEqual(["Week 2 Day 1", "Week 12", "Week 1 Day 3", "Late Topic", "Agent Topic"]);
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

test("a refused topic save says so and shows the stored list", async ({ browser }) => {
  const { ctx, p, errors, messages } = await openAs(browser, OWNER, "Owner Fake");
  await openSectionPage(p, "E2E Order");
  await openTopics(p);
  const stored = (await readDoc(SECTION)).topics;
  await expect(topicNames(p)).toHaveText(stored);
  await setTestRules({
    supers: [OWNER, SUPER], plannerOwner: OWNER,
    edit: ["allow update: if canActAsOwner(resource.data)\n                    && keepsOrDrops",
      "allow update: if false\n                    && keepsOrDrops"],
  });
  await p.fill("#new-topic-name", "Refused Topic");
  await p.locator("#add-topic-form button[type=submit]").click();
  await expect.poll(() => messages.join(" | ")).toContain("Couldn't save the topic");
  await expect(topicNames(p)).toHaveText(stored);
  await expect(p.locator("#new-topic-name")).toHaveValue("Refused Topic");
  await p.locator("#auto-order").click();
  await expect.poll(() => messages.join(" | ")).toContain("Couldn't change the order setting");
  await expect(p.locator("#auto-order")).not.toBeChecked();
  await setTestRules({ supers: [OWNER, SUPER], plannerOwner: OWNER });
  expect((await readDoc(SECTION)).topics).toEqual(stored);
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

test("only the owner, viewing their own classes, sees the automatic order checkbox", async ({ browser }) => {
  await seedDocs({
    "subjects/super-sub": { name: "E2E Super", gradeLevel: "Grade 11", schoolYear: "2026-2027", term: "Term 2", archived: false, ownerEmail: SUPER, ownerName: "Admin Fake" },
    "sections/super-sec": { subjectId: "super-sub", sectionName: "Super Section", ownerEmail: SUPER },
    "assignments/super-a": { sectionId: "super-sec", ownerEmail: SUPER, title: "Super Post", lesson: "Week 1", createdAt: 1000, type: "material" },
  });
  const hidden = async (p) => {
    await openTopics(p);
    await expect(p.locator("#topics-panel")).toBeVisible();
    await expect(p.locator("#auto-order-row")).toBeHidden();
  };

  const teacher = await openAs(browser, TEACHER, "Teacher One");
  await openSectionPage(teacher.p, "E2E Philosophy");
  await hidden(teacher.p);
  await teacher.ctx.close();

  const second = await openAs(browser, SUPER, "Admin Fake");
  await openSectionPage(second.p, "E2E Super");
  await hidden(second.p);
  await second.ctx.close();

  const owner = await openAs(browser, OWNER, "Owner Fake");
  await owner.p.waitForURL(/teacher\.html/);
  await owner.p.locator("#view-as-picker").selectOption(TEACHER);
  await openSectionPage(owner.p, "E2E Philosophy");
  await hidden(owner.p);
  // A reload forgets "view as" but reopens the same section.
  await owner.p.reload();
  await expect(owner.p.locator("#view-section-name, #section-view-name").first()).toBeVisible();
  await expect(owner.p.locator("#assignments-list .assign-row").first()).toBeVisible();
  await hidden(owner.p);
  expect(owner.errors, owner.errors.join(" | ")).toEqual([]);
  await owner.ctx.close();
});

// ---------- learner outline: Week > Day (every shown section has autoOrder) ----------
// A new learner approved into the given classes: {sectionId: {subject, autoOrder, topics}}.
async function learnerIn(browser, key, classes, docs = {}, options = {}) {
  const email = `${key}@test.com`;
  const s = await openAs(browser, email, "Learner Sample", options);
  await s.p.waitForURL(/student\.html/);
  const uid = await s.p.evaluate(async () => {
    const { auth } = await import("/js/firebase-config.js");
    await auth.authStateReady();
    return auth.currentUser.uid;
  });
  const seed = {};
  for (const [id, c] of Object.entries(classes)) {
    seed[`subjects/${id}-sub`] = { name: c.subject, gradeLevel: "Grade 10", schoolYear: "2026-2027", term: "Term 2", archived: false, ownerEmail: OWNER, ownerName: "Owner Fake" };
    seed[`sections/${id}`] = { subjectId: `${id}-sub`, sectionName: `Section ${id}`, ownerEmail: OWNER, topics: c.topics || [], autoOrder: c.autoOrder === true };
    seed[`enrollments/${id}_${uid}`] = { studentUID: uid, studentName: "Learner Sample", studentEmail: email, subjectId: `${id}-sub`, subjectName: c.subject, teacherName: "Owner Fake", sectionId: id, sectionName: `Section ${id}`, ownerEmail: OWNER, status: "approved", seen: true };
  }
  for (const [path, data] of Object.entries(docs)) seed[path] = typeof data === "function" ? data(uid) : data;
  await seedDocs(seed);
  await s.p.reload();
  await expect(s.p.locator(".outline-subject").first()).toBeAttached({ timeout: 15000 });
  return { ...s, uid };
}

const item = (sectionId, title, lesson, createdAt, extra = {}) => ({ sectionId, ownerEmail: OWNER, title, lesson, createdAt, type: "material", ...extra });
const work = (sectionId, title, lesson, createdAt, dueDate) => item(sectionId, title, lesson, createdAt, { type: "assignment", totalPoints: 10, dueDate, component: "written", allowedFileTypes: "any" });
const threePosts = (id) => ({
  [`assignments/${id}-a`]: item(id, "Post A", "Week 2 Day 1", 1000),
  [`assignments/${id}-b`]: item(id, "Post B", "Week 10", 2000),
  [`assignments/${id}-c`]: item(id, "Post C", "Week 1 Day 3", 3000),
});
const stored = ["Week 2 Day 1", "Week 10", "Week 1 Day 3"];

async function openOutline(p, subject) {
  const outline = p.locator("#course-outline");
  if (!(await outline.evaluate((d) => d.open))) await outline.locator("> summary").click();
  const group = p.locator(`.outline-subject[data-subject="${subject}"]`);
  if (!(await group.evaluate((d) => d.open))) await group.locator("> summary").click();
  return group;
}
const week = (group, n) => group.locator(`.outline-week[data-week="${n}"]`);
const isOpen = (locator) => locator.evaluate((d) => d.open);
const titles = (group) => group.locator(".outline-item-title");

for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["a 375px phone", { width: 375, height: 740 }]]) {
  test(`learner outline on ${label}: weeks and days in order, Next follows it`, async ({ browser }) => {
    const id = `out-${viewport.width}`;
    const { ctx, p, errors } = await learnerIn(browser, id, { [id]: { subject: "E2E Outline", autoOrder: true, topics: stored } }, threePosts(id), { viewport });
    const group = await openOutline(p, "E2E Outline");
    await expect(titles(group)).toHaveText(["Post C", "Post A", "Post B"]);
    await expect(group.locator(".outline-week-title")).toHaveText(["Week 1", "Week 2", "Week 10"]);
    await expect(week(group, 1).locator(".outline-lesson-head span").first()).toHaveText("Week 1 Day 3");
    await expect(week(group, 10).locator(".outline-lesson")).toHaveCount(0); // one dayless topic is drawn once
    expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    await group.locator(".outline-item", { hasText: "Post C" }).click();
    await p.locator("[data-nav-next]").click();
    await expect(p.locator(".card.is-open")).toContainText("Post A");
    expect(errors, errors.join(" | ")).toEqual([]);
    await ctx.close();
  });
}

test("learner outline: search opens a closed week and closes it again", async ({ browser }) => {
  const { ctx, p } = await learnerIn(browser, "seek", { seek: { subject: "E2E Seek", autoOrder: true } }, threePosts("seek"));
  const group = await openOutline(p, "E2E Seek");
  await week(group, 2).locator("> summary").click();
  expect(await isOpen(week(group, 2))).toBe(false);
  await p.fill("#assignment-search", "Post A");
  await expect(group.locator(".outline-item", { hasText: "Post A" })).toBeVisible();
  await expect(week(group, 10)).toBeHidden();
  await group.locator(".outline-item", { hasText: "Post A" }).click(); // on a phone this collapses the outline; desktop keeps it
  await p.fill("#assignment-search", "");
  await expect(week(group, 10)).toBeVisible();
  expect(await isOpen(week(group, 2))).toBe(true); // holds the lesson just opened
  expect(await isOpen(week(group, 10))).toBe(true);
  await ctx.close();
});

test("learner outline: a class without automatic order keeps the old order", async ({ browser }) => {
  const { ctx, p } = await learnerIn(browser, "plain", { plain: { subject: "E2E Plain", topics: stored } }, threePosts("plain"));
  const group = await openOutline(p, "E2E Plain");
  await expect(titles(group)).toHaveText(["Post A", "Post B", "Post C"]);
  await expect(group.locator(".outline-week")).toHaveCount(0);
  await expect(group.locator("details.outline-lesson")).toHaveCount(3);
  await ctx.close();
});

test("learner outline: two classes with one subject name, only one automatic, keep the old order", async ({ browser }) => {
  const { ctx, p } = await learnerIn(browser, "twin", {
    "twin-a": { subject: "E2E Twin", autoOrder: true, topics: ["Week 10"] },
    "twin-b": { subject: "E2E Twin", topics: ["Week 1"] },
  }, {
    "assignments/twin-1": item("twin-a", "Twin Ten", "Week 10", 1000),
    "assignments/twin-2": item("twin-b", "Twin One", "Week 1", 2000),
  });
  const group = await openOutline(p, "E2E Twin");
  await expect(group.locator(".outline-week")).toHaveCount(0);
  await expect(titles(group)).toHaveText(["Twin Ten", "Twin One"]);
  await ctx.close();
});

test("learner outline: weeks with work to do start open and stay as the learner left them", async ({ browser }) => {
  const { ctx, p, errors } = await learnerIn(browser, "todo", { todo: { subject: "E2E Todo", autoOrder: true } }, {
    "assignments/todo-1": work("todo", "Returned Work", "Week 1", 1000, "2020-01-10"),
    "assignments/todo-2": work("todo", "Old Missing", "Week 2", 2000, "2020-01-17"),
    "assignments/todo-3": work("todo", "This Week", "Week 3", 3000, "2099-01-01"),
    "submissions/todo-sub": (uid) => ({ studentUID: uid, studentName: "Learner Sample", assignmentId: "todo-1", sectionId: "todo", ownerEmail: OWNER, status: "returned", finalGrade: { feedback: "Fix it" }, link: "https://docs.google.com/document/d/x/edit" }),
  });
  const group = await openOutline(p, "E2E Todo");
  expect(await isOpen(week(group, 1))).toBe(true);
  expect(await isOpen(week(group, 2))).toBe(false);
  expect(await isOpen(week(group, 3))).toBe(true);
  await week(group, 2).locator("> summary").click();
  await week(group, 3).locator("> summary").click();

  await seedDocs({
    "assignments/todo-4": work("todo", "Fresh Post", "Week 4", 4000, "2099-01-01"),
    "sections/todo": { assignmentsVersion: Date.now() },
  });
  await expect(p.locator('.outline-item[data-title="Fresh Post"]')).toBeAttached({ timeout: 15000 });
  const after = await openOutline(p, "E2E Todo");
  expect(await isOpen(week(after, 2))).toBe(true);
  expect(await isOpen(week(after, 3))).toBe(false);
  expect(await isOpen(week(after, 4))).toBe(true);
  expect(errors, errors.join(" | ")).toEqual([]);
  await ctx.close();
});

test("learner outline: with nothing left to do only the last week starts open", async ({ browser }) => {
  const { ctx, p } = await learnerIn(browser, "done", { done: { subject: "E2E Done", autoOrder: true } }, {
    "assignments/done-1": work("done", "Old One", "Week 1", 1000, "2020-01-10"),
    "assignments/done-2": work("done", "Old Two", "Week 2", 2000, "2020-01-17"),
  });
  const group = await openOutline(p, "E2E Done");
  expect(await isOpen(week(group, 1))).toBe(false);
  expect(await isOpen(week(group, 2))).toBe(true);
  await ctx.close();
});

test("unlisted topics of one week show in the same order to the owner and the learner", async ({ browser }) => {
  // Document ids run against posting order, and neither topic is in the list.
  const { ctx, p } = await learnerIn(browser, "same", { same: { subject: "E2E Same", autoOrder: true } }, {
    "assignments/same-z": item("same", "Older", "Week 5", 1000),
    "assignments/same-a": item("same", "Newer", "Week 5 - Module 5", 2000),
  });
  const expected = ["Week 5", "Week 5 - Module 5"];
  const group = await openOutline(p, "E2E Same");
  await expect(group.locator(".outline-lesson-head span:first-child")).toHaveText(expected);
  await ctx.close();
  const owner = await openAs(browser, OWNER, "Owner Fake");
  await openSectionPage(owner.p, "E2E Same");
  await expect(groupNames(owner.p)).toHaveText(expected);
  await owner.ctx.close();
});

test("a topic name with no spaces wraps on a 375px phone, on both pages", async ({ browser }) => {
  const long = "Week_1_" + "inventory_management_system_".repeat(3) + "final";
  const viewport = { width: 375, height: 740 };
  const pageWidth = (p) => p.evaluate(() => document.documentElement.scrollWidth);
  const fits = (locator) => locator.evaluate((e) => e.scrollWidth <= e.clientWidth && e.getBoundingClientRect().right <= innerWidth);
  const { ctx, p, uid } = await learnerIn(browser, "wrap", { wrap: { subject: "E2E Wrap", autoOrder: true } }, {
    "assignments/wrap-1": item("wrap", "Long One", long, 1000),
    "assignments/wrap-2": item("wrap", "Short One", "Week 1", 2000),
  }, { viewport });
  expect(uid).toBeTruthy();
  const group = await openOutline(p, "E2E Wrap");
  const head = group.locator(".outline-lesson-head", { hasText: long });
  await expect(head).toBeVisible();
  expect(await fits(head)).toBe(true);
  expect(await pageWidth(p)).toBeLessThanOrEqual(viewport.width);
  await ctx.close();
  const owner = await openAs(browser, OWNER, "Owner Fake", { viewport });
  await openSectionPage(owner.p, "E2E Wrap");
  await expect(groupNames(owner.p).filter({ hasText: long })).toBeVisible();
  expect(await pageWidth(owner.p)).toBeLessThanOrEqual(viewport.width);
  await owner.ctx.close();
});

// Switching assignments on a slow connection: a late answer for assignment A
// must never show, or be saved, under assignment B. The page script is served
// with a hold point after each fetch, so a test decides which answer is late.
const SWITCHER = "switch.teacher@test.com";

const afterStatement = (pattern, extra) => [pattern, (m) => `${m} ${extra}`];
const switchPatches = [
  // openAssignment(): the assignment document itself arrives late.
  afterStatement(/\(await getDoc\(doc\(db, "assignments", assignmentId\)\)\)\.data\(\);/,
    `await window.e2eHold?.("details", assignmentId);`),
  // openAssignment(): the quiz key, attempt count and questions arrive late.
  afterStatement(/quizQuestions\(assignmentId, data\)[^\r\n]*\r?\n\s*\]\);/,
    `await window.e2eHold?.("quiz", assignmentId);`),
  // loadSubmissions(): the submissions arrive late.
  [/const \[freshSnap, freshA\] = await Promise\.all\(\[[^\r\n]*\]\);/,
    (m) => `const e2eId = state.assignmentId; ${m} await window.e2eHold?.("subs", e2eId);`],
  // loadSubmissions(): for a quiz, its review data arrives after the submissions.
  afterStatement(/quizQuestions\(assignmentId, a\)[^\r\n]*\r?\n\s*\]\);/,
    `await window.e2eHold?.("review", assignmentId);`),
  // openSubject() and openSection(): the subject or class arrives late.
  afterStatement(/const subject = \(await getDoc\(doc\(db, "subjects", subjectId\)\)\)\.data\(\);/,
    `await window.e2eHold?.("subject", subjectId);`),
  afterStatement(/state\.assignmentId = null;\s*const section = await loadSection\(sectionId\);/,
    `await window.e2eHold?.("section", sectionId);`),
  // The bell, badges and search jumps call these directly.
  [/$/, () => `\nwindow.e2eOpen = openAssignment;\nwindow.e2eGo = goToAssignment;\nwindow.e2eJump = (name, id) => { highlightStudentName = name; openAssignment(id); };\n`],
];

async function openSwitcher(browser, key) {
  await seedTeacher(SWITCHER);
  const id = (name) => `${key}-${name}`;
  const base = { ownerEmail: SWITCHER, sectionId: id("sec"), subjectId: id("subj"), type: "assignment", component: "written", allowedFileTypes: "document", lesson: "Week 1" };
  const sub = (assignment, student) => ({ assignmentId: id(assignment), studentUID: student, studentName: student, ownerEmail: SWITCHER, status: "pending", submittedAt: Date.now(), link: "https://example.com/work" });
  // One teacher per test run of this group, so only this test's subject shows.
  const env = await testEnvironment();
  await env.withSecurityRulesDisabled(async (c) => {
    const old = await getDocs(collection(c.firestore(), "subjects"));
    for (const d of old.docs) if (d.data().ownerEmail === SWITCHER) await updateDoc(d.ref, { ownerEmail: "parked@test.com" });
  });
  await seedDocs({
    [`subjects/${id("subj")}`]: { name: `Switching ${key}`, gradeLevel: "Grade 12", ownerEmail: SWITCHER, createdAt: 1 },
    [`sections/${id("sec")}`]: { name: "Sec Switch", subjectId: id("subj"), ownerEmail: SWITCHER, createdAt: 1 },
    [`assignments/${id("alpha")}`]: { ...base, title: "Alpha task", instructions: "alpha text", totalPoints: 10, createdAt: 1 },
    [`assignments/${id("bravo")}`]: { ...base, title: "Bravo task", instructions: "bravo text", totalPoints: 50, createdAt: 2 },
    [`assignments/${id("quiz")}`]: { ...base, title: "Quiz task", allowedFileTypes: "quiz", totalPoints: 1, createdAt: 3, quiz: { secondsPerItem: 60 } },
    [`quizItems/${id("quiz")}`]: { ownerEmail: SWITCHER, questions: [{ id: "q1", type: "tf", text: "Made-up item" }] },
    [`quizKeys/${id("quiz")}`]: { assignmentId: id("quiz"), ownerEmail: SWITCHER, answers: { q1: true }, v: 2 },
    [`submissions/${id("alpha")}_s1`]: sub("alpha", "ALPHA LEARNER"),
    [`submissions/${id("bravo")}_s2`]: sub("bravo", "BRAVO LEARNER"),
  });

  // Without serviceWorkers: "block" the offline cache serves the real file.
  const ctx = await browser.newContext({ serviceWorkers: "block" });
  const p = await ctx.newPage();
  await blockProduction(p);
  const errors = trackPageErrors(p);
  p.on("dialog", (d) => d.accept());
  let patched = false;
  await p.route("**/js/teacher.js*", async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    for (const [find, replace] of switchPatches) {
      expect(body, `teacher.js no longer matches ${find}`).toMatch(find);
      body = body.replace(find, replace);
    }
    patched = true;
    await route.fulfill({ response, body });
  });
  await p.addInitScript(() => {
    window.e2eHold = (kind, assignmentId) => {
      if (window.e2eBlock !== `${kind}:${assignmentId}`) return null;
      window.e2eBlock = "";
      return new Promise((release) => { window.e2eRelease = release; });
    };
  });
  await signIn(p, SWITCHER, "Switch Teacher");
  await p.waitForURL(/teacher\.html/);
  await p.locator("#subjects-list [data-open]", { hasText: "Open" }).first().click();
  await p.locator("#sections-list [data-open]").first().click();
  await expect(p.locator("#assignments-list")).toContainText("Alpha task");
  expect(patched, "teacher.js was not rewritten").toBe(true);

  // Only the groups that hold assignment rows, or the "..." menus cover the buttons.
  const openGroups = () => p.evaluate(() => document.querySelectorAll("#assignments-list details")
    .forEach((d) => { if (d.querySelector(".assign-row")) d.open = true; }));
  await openGroups();
  return {
    ctx, p, errors, id,
    home: () => p.locator("#go-home").click(),
    // Only this view is showing.
    on: async (view) => {
      await expect(p.locator(`#${view}`)).toBeVisible();
      await expect(p.locator("#view-assignment")).toBeHidden();
    },
    tap: (title) => p.locator("#assignments-list .assign-row", { hasText: title }).locator("[data-open]").first().click(),
    back: async () => { await p.locator("#back-to-section").click(); await openGroups(); },
    hold: (kind, name) => p.evaluate((v) => { window.e2eBlock = v; }, `${kind}:${id(name)}`),
    // Waits until the held request is really waiting, then lets it finish.
    release: async () => {
      await p.evaluate(() => { window.e2eRelease(); window.e2eRelease = null; });
      await p.waitForTimeout(500);
    },
    held: () => p.waitForFunction(() => !!window.e2eRelease),
    save: async () => {
      const editor = p.locator("#view-assignment details", { has: p.locator("#edit-assignment-form") });
      await editor.evaluate((d) => { d.open = true; });
      await p.locator('#edit-assignment-form button[type="submit"]').click();
      await expect(p.getByText("Saved.", { exact: true })).toBeVisible();
    },
    names: () => p.locator('#submissions-list strong[id^="sub-name-"]').allTextContents(),
  };
}

const bravoAsSeeded = { title: "Bravo task", instructions: "bravo text", totalPoints: 50 };

test("switching: late details of A never replace B's form, and Save leaves B as it was", async ({ browser }) => {
  const t = await openSwitcher(browser, "details");
  await t.hold("details", "alpha");
  await t.tap("Alpha task");
  await t.held();
  await t.tap("Bravo task");
  await expect(t.p.locator("#assignment-view-title")).toHaveText("Bravo task");
  await t.release();
  await expect.soft(t.p.locator("#assignment-view-title")).toHaveText("Bravo task");
  await expect.soft(t.p.locator("#edit-assignment-title")).toHaveValue("Bravo task");
  await t.save();
  expect(await readDoc(`assignments/${t.id("bravo")}`)).toMatchObject(bravoAsSeeded);
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: late submissions of A are not listed or remembered under B", async ({ browser }) => {
  const t = await openSwitcher(browser, "subs");
  await t.hold("subs", "alpha");
  await t.tap("Alpha task");
  await t.held();
  await t.back();
  await t.tap("Bravo task");
  await expect.poll(t.names).toEqual(["BRAVO LEARNER"]);
  await t.release();
  expect.soft(await t.names()).toEqual(["BRAVO LEARNER"]);
  // The filter redraws from what was remembered.
  await t.p.selectOption("#submission-filter", "pending");
  await t.p.waitForTimeout(500);
  expect(await t.names()).toEqual(["BRAVO LEARNER"]);
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: Save while B is still loading writes the form to A, not to B", async ({ browser }) => {
  const t = await openSwitcher(browser, "gap");
  await t.tap("Alpha task");
  await expect.poll(t.names).toEqual(["ALPHA LEARNER"]);
  await t.hold("details", "bravo");
  // The bell and the global search call openAssignment() directly like this,
  // while A's form is still on screen.
  await t.p.evaluate((bravo) => { window.e2eOpen(bravo); }, t.id("bravo"));
  await t.held();
  await t.p.locator("#view-assignment details", { has: t.p.locator("#edit-assignment-form") }).evaluate((d) => { d.open = true; });
  await t.p.fill("#edit-assignment-title", "Alpha task, edited");
  await t.save();
  expect.soft(await readDoc(`assignments/${t.id("bravo")}`)).toMatchObject(bravoAsSeeded);
  expect(await readDoc(`assignments/${t.id("alpha")}`)).toMatchObject({ title: "Alpha task, edited", instructions: "alpha text", totalPoints: 10 });
  await t.release();
  await expect(t.p.locator("#edit-assignment-title")).toHaveValue("Bravo task");
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: a late quiz answer does not put A's quiz builder on B's form", async ({ browser }) => {
  const t = await openSwitcher(browser, "quiz");
  await t.hold("quiz", "quiz");
  await t.tap("Quiz task");
  await t.held();
  await t.tap("Bravo task");
  await expect(t.p.locator("#assignment-view-title")).toHaveText("Bravo task");
  await t.release();
  await expect(t.p.locator("#edit-assignment-quiz-builder")).toBeEmpty();
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: late quiz review data of A does not redraw B's list", async ({ browser }) => {
  const t = await openSwitcher(browser, "review");
  await t.hold("review", "quiz");
  await t.tap("Quiz task");
  await t.held();
  await t.back();
  await t.tap("Bravo task");
  await expect.poll(t.names).toEqual(["BRAVO LEARNER"]);
  await t.release();
  expect(await t.names()).toEqual(["BRAVO LEARNER"]);
  await expect(t.p.locator("#submissions-list")).not.toContainText("time limit");
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: editing one assignment and saving stores and shows the change", async ({ browser }) => {
  const t = await openSwitcher(browser, "normal");
  await t.tap("Alpha task");
  await expect.poll(t.names).toEqual(["ALPHA LEARNER"]);
  await t.p.locator("#view-assignment details", { has: t.p.locator("#edit-assignment-form") }).evaluate((d) => { d.open = true; });
  await t.p.fill("#edit-assignment-title", "Alpha task, revised");
  await t.p.fill("#edit-assignment-total-points", "20");
  await t.save();
  await expect(t.p.locator("#assignment-view-title")).toHaveText("Alpha task, revised");
  await expect(t.p.locator("#edit-assignment-total-points")).toHaveValue("20");
  expect(await readDoc(`assignments/${t.id("alpha")}`)).toMatchObject({ title: "Alpha task, revised", instructions: "alpha text", totalPoints: 20 });
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: Home while an assignment is loading keeps the teacher on Home", async ({ browser }) => {
  const t = await openSwitcher(browser, "home");
  await t.hold("details", "alpha");
  await t.tap("Alpha task");
  await t.held();
  await t.home();
  await t.release();
  await t.on("view-subjects");
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: Back to section while the next assignment is loading stays on the section", async ({ browser }) => {
  const t = await openSwitcher(browser, "leave");
  await t.tap("Alpha task");
  await expect.poll(t.names).toEqual(["ALPHA LEARNER"]);
  await t.hold("details", "bravo");
  await t.p.evaluate((bravo) => { window.e2eOpen(bravo); }, t.id("bravo"));
  await t.held();
  await t.back();
  await t.release();
  await t.on("view-section");
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: Home while a subject is loading keeps the teacher on Home", async ({ browser }) => {
  const t = await openSwitcher(browser, "subject");
  await t.home();
  await t.hold("subject", "subj");
  await t.p.locator("#subjects-list [data-open]", { hasText: "Open" }).first().click();
  await t.held();
  await t.home();
  await t.release();
  await t.on("view-subjects");
  await expect(t.p.locator("#view-subject")).toBeHidden();
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

for (const kind of ["subject", "section"]) {
  test(`switching: a jump to an assignment stops when the teacher leaves while the ${kind} loads`, async ({ browser }) => {
    const t = await openSwitcher(browser, `jump-${kind}`);
    await t.home();
    await t.hold(kind, kind === "subject" ? "subj" : "sec");
    await t.p.evaluate((ids) => { window.e2eGo(...ids); }, [t.id("subj"), t.id("sec"), t.id("alpha")]);
    await t.held();
    await t.home();
    await t.release();
    await t.p.waitForTimeout(1500);
    await t.on("view-subjects");
    await expect(t.p.locator("#view-section")).toBeHidden();
    expect(t.errors).toEqual([]);
    await t.ctx.close();
  });
}

test("switching: nothing of A stays under B's title while B's submissions load", async ({ browser }) => {
  const t = await openSwitcher(browser, "stale");
  await seedDocs({
    [`submissions/${t.id("alpha")}_s3`]: { assignmentId: t.id("alpha"), studentUID: "s3", studentName: "GRADED LEARNER", ownerEmail: SWITCHER, status: "published", submittedAt: 1, link: "https://example.com/work", finalGrade: { score: 9 } },
  });
  await t.tap("Alpha task");
  await expect(t.p.locator("#scores-summary")).toContainText("1 graded");
  await t.back();
  await t.hold("subs", "bravo");
  await t.tap("Bravo task");
  await t.held();
  await expect(t.p.locator("#assignment-view-title")).toHaveText("Bravo task");
  expect.soft(await t.names()).toEqual([]);
  await expect.soft(t.p.locator("#scores-summary")).toBeEmpty();
  await expect.soft(t.p.locator("#images-gallery")).toBeEmpty();
  await t.release();
  await expect.poll(t.names).toEqual(["BRAVO LEARNER"]);
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: a search highlight for A is not carried over to B", async ({ browser }) => {
  const t = await openSwitcher(browser, "mark");
  await t.hold("details", "alpha");
  await t.p.evaluate((alpha) => { window.e2eJump("LEARNER", alpha); }, t.id("alpha"));
  await t.held();
  await t.tap("Bravo task");
  await expect.poll(t.names).toEqual(["BRAVO LEARNER"]);
  await t.release();
  await expect(t.p.locator("#submissions-list [data-search-highlight]")).toHaveCount(0);
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: a search highlight still marks the row it was meant for", async ({ browser }) => {
  const t = await openSwitcher(browser, "marked");
  await t.p.evaluate((alpha) => { window.e2eJump("LEARNER", alpha); }, t.id("alpha"));
  await expect(t.p.locator("#submissions-list [data-search-highlight]")).toHaveCount(1);
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("switching: Back after editing a title shows the new title in the class list", async ({ browser }) => {
  const t = await openSwitcher(browser, "retitle");
  await t.tap("Alpha task");
  await expect.poll(t.names).toEqual(["ALPHA LEARNER"]);
  await t.p.locator("#view-assignment details", { has: t.p.locator("#edit-assignment-form") }).evaluate((d) => { d.open = true; });
  await t.p.fill("#edit-assignment-title", "Alpha task, renamed");
  await t.save();
  await t.back();
  await expect(t.p.locator("#assignments-list")).toContainText("Alpha task, renamed");
  expect(t.errors).toEqual([]);
  await t.ctx.close();
});

test("only a super admin sees the AI tools; a co-teacher does not", async ({ browser }) => {
  const OWNER = "ai.owner@test.com";
  const CO = "ai.coteacher@test.com";
  await seedTeacher(CO);
  await seedDocs({
    "subjects/ai-sub": { name: "AI Gate", gradeLevel: "Grade 12", schoolYear: "2026-2027", ownerEmail: CO },
    "sections/ai-sec": { name: "Gate", subjectId: "ai-sub", ownerEmail: CO, joinCode: "AIGATE" },
  });

  // A key saved in this browser must survive a co-teacher saving Settings.
  const co = await openAsAdmin(browser, CO, "Co Teacher", { owner: OWNER });
  await co.p.waitForURL(/teacher\.html/);
  await co.p.evaluate(() => {
    localStorage.clear();
    localStorage.setItem("groqApiKey", "made-up-groq");
    localStorage.setItem("geminiApiKey", "made-up-gemini");
  });
  await co.p.reload();
  await expect(co.p.locator("#role-badge")).toHaveText("Teacher");
  await expect(co.p.locator("#toggle-code-gen")).toBeHidden();
  await co.p.locator("#toggle-settings").click();
  await expect(co.p.locator("#emailjs-service-id")).toBeVisible();
  await expect(co.p.locator("#gemini-settings-section")).toBeHidden();
  await co.p.locator("#settings-form button[type=submit]").click();
  await expect(co.p.locator("#settings-message")).toContainText("Saved");
  expect(await co.p.evaluate(() => [localStorage.getItem("groqApiKey"), localStorage.getItem("geminiApiKey")]))
    .toEqual(["made-up-groq", "made-up-gemini"]);

  // A saved navigation state must not reopen the hidden page.
  await co.p.evaluate(() => sessionStorage.setItem("teacherNavState", JSON.stringify({ view: "view-code-gen" })));
  await co.p.reload();
  await expect(co.p.locator("#view-subjects")).toBeVisible();
  await expect(co.p.locator("#view-code-gen")).toBeHidden();

  await co.p.locator("#toggle-quizzes").click();
  await expect(co.p.locator("#view-quizzes")).not.toContainText("with AI");
  await co.p.selectOption("#quiz-new-section", "ai-sec");
  await co.p.locator("#quiz-new-go").click();
  await expect(co.p.locator(".quiz-builder")).toBeVisible();
  await expect(co.p.locator(".qb-ai")).toBeHidden();
  expect(co.errors, co.errors.join(" | ")).toEqual([]);
  await co.ctx.close();

  const own = await openAsAdmin(browser, OWNER, "Owner", { owner: OWNER });
  await own.p.waitForURL(/teacher\.html/);
  await expect(own.p.locator("#toggle-code-gen")).toBeVisible();
  await own.p.locator("#toggle-settings").click();
  await expect(own.p.locator("#groq-key")).toBeVisible();
  await own.p.locator("#toggle-quizzes").click();
  await expect(own.p.locator("#view-quizzes")).toContainText("with AI");
  expect(own.errors, own.errors.join(" | ")).toEqual([]);
  await own.ctx.close();
});
