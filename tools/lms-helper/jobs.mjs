// Job claiming and finishing. The admin key skips the database rules, so the
// checks the rules make for the page are repeated here: owner, type, state and
// the section's owner. Every step is a transaction.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { db, FieldValue, OWNER_EMAIL, assertOwned } from "../lms-agent/admin.mjs";

export const CLAIM_MS = 25 * 60000;
export const TYPES = ["splitBow", "makeItem", "checkAll", "undoPublish"];
// The only text ever saved as a reason: nothing from Claude or the system.
export const REASONS = {
  stoppedTwice: "The laptop stopped twice during this job.",
  notSupported: "This helper cannot do that yet.",
  noSection: "That class was not found.",
  limit: "Claude limit reached. Try again later.",
  timeout: "Claude took too long. Try again.",
  failed: "Claude could not be started on the laptop. Check the helper.",
  bad: "Claude's answer could not be used. Try again.",
  check: "The day split did not match the file. Try again.",
  noText: "The file text is missing.",
  error: "Something went wrong on the laptop. Try again.",
};
const JOB_ID = /^[A-Za-z0-9]{20}$/;
const stamp = () => FieldValue.serverTimestamp();
const mine = (email) => String(email || "").trim().toLowerCase() === OWNER_EMAIL;
const needs = (reason) => ({ state: "needs", reason: REASONS[reason], claim: FieldValue.delete(), updatedAt: stamp() });

// Returns the job when this run now holds it, or null when there is nothing for it.
export function claimJob(ref, { runId, now = Date.now() }) {
  return db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (!job || !mine(job.ownerEmail) || !TYPES.includes(job.type)) return null;
    const expired = job.state === "working" && !(job.claim?.until >= now);
    if (job.state !== "waiting" && !expired) return null;
    const section = (await tx.get(db.collection("sections").doc(String(job.sectionId)))).data();
    // A section with no ownerEmail is the owner's, as in the rules.
    try { assertOwned(section && { ownerEmail: OWNER_EMAIL, ...section }, "section"); }
    catch { tx.update(ref, needs("noSection")); return null; }
    const attempt = expired ? (job.claim?.attempt || 1) + 1 : 1;
    if (attempt >= 3) { tx.update(ref, needs("stoppedTwice")); return null; }
    const claim = { until: now + CLAIM_MS, attempt, runId };
    const gone = expired ? {} : Object.fromEntries(
      ["reason", "preview", "previewHash", "approvedHash", "approvedAt"].map((k) => [k, FieldValue.delete()]));
    tx.update(ref, { ...gone, state: "working", claim, updatedAt: stamp() });
    return { ...job, claim };
  });
}

// Only the run that still holds the claim may write, so a late helper cannot
// overwrite a newer one.
function ifHeld(ref, runId, change) {
  return db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (job?.state !== "working" || job.claim?.runId !== runId) return false;
    tx.update(ref, change);
    return true;
  });
}
export const renewClaim = (ref, runId, now = Date.now()) => ifHeld(ref, runId, { "claim.until": now + CLAIM_MS, updatedAt: stamp() });
export const finishReady = (ref, runId, preview) =>
  ifHeld(ref, runId, { state: "ready", preview, claim: FieldValue.delete(), updatedAt: stamp() });
export const finishNeeds = (ref, runId, reason) => ifHeld(ref, runId, needs(REASONS[reason] ? reason : "error"));

const jobFolder = (jobsDir, id) => (JOB_ID.test(id) ? join(jobsDir, id) : null);
const remove = (dir) => rmSync(dir, { recursive: true, force: true });

// Deletes job folders older than `maxAgeMs`, and nothing else.
export function cleanFolders(jobsDir, maxAgeMs = 48 * 3600000, now = Date.now()) {
  if (!existsSync(jobsDir)) return 0;
  let removed = 0;
  for (const entry of readdirSync(jobsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !JOB_ID.test(entry.name)) continue;
    const dir = join(jobsDir, entry.name);
    if (now - statSync(dir).mtimeMs > maxAgeMs) { remove(dir); removed++; }
  }
  return removed;
}

// One job from claim to ready or needs. `at(name)` marks the steps; a test
// throws there to stand in for a crash, which leaves everything as it was.
export async function runJob(ref, { handlers, jobsDir, runId, now = Date.now(), at = () => {} }) {
  const dir = jobFolder(jobsDir, ref.id);
  if (!dir) return "skipped";
  const job = await claimJob(ref, { runId, now });
  if (!job) return "skipped";
  let crashed = null;
  const mark = (name) => { try { at(name); } catch (e) { crashed = e; throw e; } };
  mark("claimed");
  const handler = handlers[job.type];
  if (!handler) { await finishNeeds(ref, runId, "notSupported"); return "needs"; }
  if (job.claim.attempt === 1) remove(dir); // "Try again" starts clean
  mkdirSync(dir, { recursive: true });
  mark("folder");
  const renew = setInterval(() => { renewClaim(ref, runId).catch(() => {}); }, 5 * 60000);
  let result;
  try {
    result = await handler(job, { dir, at: mark });
  } catch (e) {
    if (e === crashed) throw e;
    result = { needs: "error" };
  } finally {
    clearInterval(renew);
  }
  mark("beforeReady");
  const state = result.needs ? "needs" : "ready";
  if (result.needs) await finishNeeds(ref, runId, result.needs);
  else await finishReady(ref, runId, result.preview);
  mark("afterReady");
  remove(dir);
  return state;
}
