#!/usr/bin/env node
// Uptime check for the live sites and the LMS database, run every 15 minutes by
// .github/workflows/uptime.yml. Read-only GETs, no sign-in. Not deployed.
// How it works and its limits: docs/design-notes/monitoring.md.
//
//   node scripts/uptime-check.mjs              run the checks, write the results file
//   node scripts/uptime-check.mjs --alert      open/update/close the GitHub alert issue
//   node scripts/uptime-check.mjs --test-alert open a TEST issue and close it

import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ATTEMPTS = 3;
const RETRY_DELAY = 20000;
const TIMEOUT = 15000;

export const ALERT_TITLE = "[uptime] Live site alert";
const TEST_TITLE = "[uptime TEST] Test alert, nothing is broken";
const BOT = "github-actions[bot]";

export function readProjectId(configText) {
  const match = /projectId:\s*"([a-z0-9-]+)"/.exec(configText);
  if (!match) throw new Error("projectId not found in js/firebase-config.js");
  return match[1];
}

export function buildChecks(projectId) {
  return [
    { id: "lms", name: "LMS site", url: "https://deped-class-submissions.vercel.app", expect: "Class Submissions" },
    { id: "tracer", name: "Graduate tracer site", url: "https://project-gts-tracer.vercel.app", expect: "Graduate Tracer System" },
    { id: "attendance", name: "Attendance site", url: "https://anhs-attendance.web.app", expect: "Attendance" },
    {
      id: "database", name: "LMS database", firestore: true,
      url: `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/subjects/healthcheck`,
    },
  ];
}

export function classifySite(status, body, expected) {
  if (status !== 200) return { ok: false, detail: `page answered HTTP ${status}` };
  if (!body.includes(expected)) return { ok: false, detail: `page loaded but "${expected}" is missing` };
  return { ok: true, detail: "page loads" };
}

// The request is signed out, so a healthy database REFUSES it.
export function classifyFirestore(status, body) {
  let code;
  try { code = JSON.parse(body)?.error?.status; } catch { /* not JSON */ }
  if (status === 429 || code === "RESOURCE_EXHAUSTED") return { ok: false, detail: "daily free limit reached or too many requests" };
  if (status === 403 && code === "PERMISSION_DENIED") return { ok: true, detail: "answers, and refuses signed-out reads" };
  // Issues and Actions logs here are public: keep this wording neutral.
  if (status === 200 || status === 404) return { ok: false, detail: `unexpected answer (HTTP ${status}), see the monitoring notes` };
  return { ok: false, detail: `not answering (HTTP ${status})` };
}

async function attempt(check, fetchFn, timeout) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new DOMException("timed out", "TimeoutError")), timeout);
  try {
    const res = await fetchFn(check.url, { signal: abort.signal, cache: "no-store" });
    const body = await res.text();
    return check.firestore ? classifyFirestore(res.status, body) : classifySite(res.status, body, check.expect);
  } catch {
    const why = abort.signal.aborted ? "no answer (timed out)" : "could not connect";
    return { ok: false, detail: check.firestore ? `not answering (${why})` : why };
  } finally {
    clearTimeout(timer);
  }
}

export async function runCheck(check, {
  fetch: fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  attempts = ATTEMPTS, delay = RETRY_DELAY, timeout = TIMEOUT,
} = {}) {
  let result;
  for (let i = 0; i < attempts; i++) {
    if (i) await sleep(delay);
    result = await attempt(check, fetchFn, timeout);
    if (result.ok) break;
  }
  return { id: check.id, name: check.name, ...result };
}

export const runChecks = (checks, opts) => Promise.all(checks.map((c) => runCheck(c, opts)));

// ---------- alerting ----------
const marker = (ids) => `<!-- failing: ${ids.join(",")} -->`;
const readMarker = (text) => /<!-- failing: ([a-z,]*) -->/.exec(text || "")?.[1];

// The repo is public, so anyone can open an issue: only the bot's own count.
const ownAlert = (issues) =>
  issues.find((i) => i.user?.login === BOT && i.title === ALERT_TITLE && !i.pull_request);

// The failing set already reported is kept in a hidden line of the issue body.
export function decideAlert(results, issues) {
  const failing = results.filter((r) => !r.ok).map((r) => r.id).sort();
  const open = ownAlert(issues);
  if (!open) return { action: failing.length ? "open" : "none", failing };
  if (!failing.length) return { action: "close", number: open.number, failing };
  const action = readMarker(open.body) === failing.join(",") ? "none" : "comment";
  return { action, number: open.number, failing };
}

const manila = (date) =>
  new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", dateStyle: "medium", timeStyle: "short" }).format(date) +
  " (Asia/Manila)";

function report(results, { runUrl, now }) {
  const failed = results.filter((r) => !r.ok);
  return [
    "What failed:",
    ...failed.map((r) => `- ${r.name}: ${r.detail}`),
    "",
    `Time: ${manila(now)}`,
    `Run: ${runUrl}`,
    "",
    "Check first:",
    "- Vercel dashboard: is the latest deployment of the site healthy?",
    "- Firebase console, Firestore, Usage tab: was today's free limit reached? (Attendance: its own Firebase project.)",
  ].join("\n");
}

const openIssues = (gh, repo) =>
  gh("GET", `repos/${repo}/issues?state=open&creator=${encodeURIComponent(BOT)}&per_page=100`);

export async function alertIssues(results, { gh = ghApi, repo, owner, runUrl, now = new Date() }) {
  const issues = await openIssues(gh, repo);
  const decision = decideAlert(results, issues);
  const { action, number, failing } = decision;
  const path = `repos/${repo}/issues`;

  if (action === "open") {
    const body = `@${owner} the uptime check failed.\n\n${report(results, { runUrl, now })}\n\n` +
      `This issue closes by itself when everything passes again.\n${marker(failing)}`;
    await gh("POST", path, { title: ALERT_TITLE, assignees: [owner], body });
  } else if (action === "comment") {
    const body = `The list of failing checks changed.\n\n${report(results, { runUrl, now })}\n${marker(failing)}`;
    await gh("POST", `${path}/${number}/comments`, { body });
    const old = ownAlert(issues).body || "";
    await gh("PATCH", `${path}/${number}`, { body: `${old.replace(/\n?<!-- failing: [a-z,]* -->/g, "")}\n${marker(failing)}` });
  } else if (action === "close") {
    const body = `Recovered: all checks pass.\n\nTime: ${manila(now)}\nRun: ${runUrl}`;
    await gh("POST", `${path}/${number}/comments`, { body });
    await gh("PATCH", `${path}/${number}`, { state: "closed", state_reason: "completed" });
  }
  return decision;
}

export async function testAlert({ gh = ghApi, repo, owner, runUrl, now = new Date() }) {
  const issue = await gh("POST", `repos/${repo}/issues`, {
    title: TEST_TITLE,
    assignees: [owner],
    body: `@${owner} this is a TEST of the uptime alert. Nothing is broken.\n\nTime: ${manila(now)}\nRun: ${runUrl}`,
  });
  await gh("PATCH", `repos/${repo}/issues/${issue.number}`, { state: "closed", state_reason: "completed" });
}

// No shell: the request body goes in on stdin. A gh failure throws, which fails
// the job, and GitHub then emails about the failed run.
function ghApi(method, path, body) {
  const args = ["api", "--method", method, path];
  if (body) args.push("--input", "-");
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", input: body ? JSON.stringify(body) : "" }));
}

// ---------- command line ----------
async function main(args) {
  const file = process.env.UPTIME_RESULTS || join(tmpdir(), "uptime-results.json");
  const env = process.env;
  const ctx = {
    repo: env.GITHUB_REPOSITORY,
    owner: env.REPO_OWNER,
    runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
  };
  if (args.includes("--test-alert")) return testAlert(ctx);
  if (args.includes("--alert")) {
    const { action } = await alertIssues(JSON.parse(readFileSync(file, "utf8")), ctx);
    return console.log(`Alert: ${action}`);
  }
  const config = readFileSync(new URL("../js/firebase-config.js", import.meta.url), "utf8");
  const results = await runChecks(buildChecks(readProjectId(config)));
  for (const r of results) console.log(`${r.ok ? "OK    " : "FAILED"} ${r.name}: ${r.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `${failed} of ${results.length} checks failed.` : `All ${results.length} checks passed.`);
  writeFileSync(file, JSON.stringify(results));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
