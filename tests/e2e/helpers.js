// Shared helpers for the emulator-backed user-flow tests (flows.spec.js).
// Everything here talks ONLY to the local Firebase emulators (project
// demo-lms-e2e); production hosts are aborted as a second safety net.

import { initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, setDoc, getDoc } from "firebase/firestore";
import { readFileSync } from "node:fs";

export const PROJECT = "demo-lms-e2e";
const PROD_HOSTS = ["firestore.googleapis.com", "identitytoolkit.googleapis.com", "securetoken.googleapis.com"];

let testEnv;
export async function testEnvironment() {
  if (!testEnv) {
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT,
      firestore: { host: "127.0.0.1", port: 8080, rules: readFileSync("firestore.rules", "utf8") },
    });
  }
  return testEnv;
}

// Grant a teacher account (what the super admin does from Settings).
export async function seedTeacher(email) {
  const env = await testEnvironment();
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), "teachers", email), { email, addedAt: Date.now() });
  });
}

export async function resetData() {
  const env = await testEnvironment();
  await env.clearFirestore();
  await fetch(`http://127.0.0.1:9099/emulator/v1/projects/${PROJECT}/accounts`, { method: "DELETE" });
}

export async function blockProduction(page) {
  await page.route("**/*", (route) => {
    const host = new URL(route.request().url()).hostname;
    return PROD_HOSTS.includes(host) ? route.abort() : route.continue();
  });
}

export function trackPageErrors(page) {
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  return errors;
}

// Signs in through the Auth emulator with a fake (unsigned) Google token -
// the emulator accepts it - then lets index.html's own onAuthStateChanged
// route to the right dashboard, exactly like a real sign-in.
export async function signIn(page, email, name, path = "/index.html") {
  const sep = path.includes("?") ? "&" : "?";
  await page.goto(`${path}${sep}emu=1`);
  await page.waitForFunction(() => !!document.getElementById("signin-prompt"));
  await page.evaluate(async ({ email, name }) => {
    const { auth } = await import("/js/firebase-config.js");
    const m = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js");
    const token = JSON.stringify({ sub: "uid-" + email.replace(/\W/g, ""), email, email_verified: true, name });
    await m.signInWithCredential(auth, m.GoogleAuthProvider.credential(token));
  }, { email, name });
}

// A made-up super admin, so no real account is used in tests: added to the
// emulator's copy of the rules and to the config served to one test page.
export async function allowSuperAdminInRules(...emails) {
  await setTestRules({ supers: emails });
}

// Loads the emulator's copy of the rules with made-up super admins added and,
// when given, a made-up planner owner. `edit` can break a rule on purpose.
// Every replacement must change something, so a reworded rule cannot turn a
// test into one that checks nothing.
export async function setTestRules({ supers = [], plannerOwner = "", edit = null } = {}) {
  let rules = readFileSync("firestore.rules", "utf8").replace(/\r\n/g, "\n");
  const swap = (from, to) => {
    const next = rules.replace(from, to);
    if (next === rules) throw new Error("test rules: nothing matched " + from);
    rules = next;
  };
  if (supers.length) swap("request.auth.token.email in [", `request.auth.token.email in [${supers.map((e) => `'${e}', `).join("")}`);
  if (plannerOwner) swap(/(function isPlannerOwner\(\) \{[^}]*?request\.auth\.token\.email == )"[^"]*"/, `$1"${plannerOwner}"`);
  if (edit) swap(edit[0], edit[1]);
  await initializeTestEnvironment({ projectId: PROJECT, firestore: { host: "127.0.0.1", port: 8080, rules } });
}

export async function addSuperAdmin(page, email) {
  await page.route("**/js/firebase-config.js*", async (route) => {
    const res = await route.fetch();
    const body = (await res.text()).replace("export const SUPER_ADMINS = [", `export const SUPER_ADMINS = ["${email}",`);
    await route.fulfill({ response: res, body });
  });
}

// Serves one test page a config whose ADMIN_EMAIL (the primary owner) and
// extra super admins are made-up accounts.
export async function useTestAdmins(page, owner, ...supers) {
  await page.route("**/js/firebase-config.js*", async (route) => {
    const res = await route.fetch();
    const body = (await res.text())
      .replace(/export const ADMIN_EMAIL = "[^"]*";/, `export const ADMIN_EMAIL = "${owner}";`)
      .replace("export const SUPER_ADMINS = [", `export const SUPER_ADMINS = [${supers.map((e) => `"${e}", `).join("")}`);
    await route.fulfill({ response: res, body });
  });
}

// Writes documents straight into the emulator, rules bypassed: {"col/id": data}.
export async function seedDocs(docs) {
  const env = await testEnvironment();
  await env.withSecurityRulesDisabled(async (ctx) => {
    for (const [path, data] of Object.entries(docs)) await setDoc(doc(ctx.firestore(), path), data, { merge: true });
  });
}

export async function readDoc(path) {
  const env = await testEnvironment();
  let data;
  await env.withSecurityRulesDisabled(async (ctx) => { data = (await getDoc(doc(ctx.firestore(), path))).data(); });
  return data;
}

// A signed-in page where `owner` stands in for ADMIN_EMAIL, both in the page's
// config and in the emulator's rules.
export async function openAsAdmin(browser, email, name, { owner, supers = [], options = {} }) {
  await setTestRules({ supers: [owner, ...supers], plannerOwner: owner });
  const ctx = await browser.newContext({ serviceWorkers: "block", ...options });
  const p = await ctx.newPage();
  await blockProduction(p);
  await useTestAdmins(p, owner, ...supers);
  const errors = trackPageErrors(p);
  const messages = [];
  const answers = []; // queued replies for prompt()
  p.on("dialog", (d) => { messages.push(d.message()); d.accept(d.type() === "prompt" ? answers.shift() : undefined); });
  await signIn(p, email, name);
  return { ctx, p, errors, messages, answers };
}
