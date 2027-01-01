// Job claiming and finishing. The admin key skips the database rules, so the
// checks the rules make for the page are repeated here: owner, type, state and
// the section's owner. Every step is a transaction.
import { createHash } from "node:crypto";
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
  sendError: "The job stopped while sending. Try again.",
  changed: "The preview changed. Make a new version.",
  old: "The approval was more than 12 hours old. Send it again.",
  noClass: "Add this class to the helper settings file.",
  noDay: "That day is not in the lesson plan.",
  writerLimit: "The free Groq or Gemini limit is reached. Try again later.",
  writerKey: "Groq or Gemini refused the key. Check the keys on the laptop.",
  writerSlow: "Groq or Gemini took too long. Try again.",
  writerFailed: "The module app could not write the module. Try again.",
  noApp: "The module app could not be loaded on the laptop. Run npm ci in it.",
  points: "A performance task needs at least 4 points.",
  noRclone: "The Drive upload tool was not found on the laptop.",
  render: "The files could not be made on the laptop.",
  leak: "The task showed answers, so it was not kept. Try again.",
  drive: "The Drive copy did not match. Try again.",
  noKey: "The private answer key is missing. Make a new version.",
  tableChanged: "The table changed on another screen. Check it, then publish again.",
  oldCheck: "This check is more than 24 hours old. Check again.",
  oldUndo: "The undo request is more than 12 hours old. Try again if you still want it.",
  noCheck: "The checked work is no longer on the laptop. Check again.",
  noUndo: "The undo record was not found on the laptop.",
  undoPart: "Some scores could not be taken back. Try again.",
  marker: "Scores were saved, but some learners may not see them yet. Try again.",
};
export const CHECK_MS = 24 * 3600000;
const APPROVAL_MS = 12 * 3600000;
const SENDABLE = ["makeItem", "checkAll"];
export const reviewRef = (id) => db.collection("agentReviews").doc(id);
const JOB_ID = /^[A-Za-z0-9]{20}$/;
const stamp = () => FieldValue.serverTimestamp();
const mine = (email) => String(email || "").trim().toLowerCase() === OWNER_EMAIL;
// A check with no "publishing" mark has published nothing, so it must stay cancellable.
const needs = (reason, job) => ({
  state: "needs", reason: REASONS[reason], claim: FieldValue.delete(), updatedAt: stamp(),
  ...(job?.type === "checkAll" && !job.step && { sendStartedAt: FieldValue.delete() }),
});

// The same text for the same content, whatever order the database returns keys in.
const sorted = (v) => (Array.isArray(v) ? v.map(sorted)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
export const hashOf = (value) => createHash("sha256").update(JSON.stringify(sorted(value))).digest("hex");

// Takes the job for this run: owner, type, section and attempts are checked here.
// `held` is the state the job is in while it runs.
async function take(tx, ref, job, held, runId, now) {
  const section = (await tx.get(db.collection("sections").doc(String(job.sectionId)))).data();
  // A section with no ownerEmail is the owner's, as in the rules.
  try { assertOwned(section && { ownerEmail: OWNER_EMAIL, ...section }, "section"); }
  catch { tx.update(ref, needs("noSection", job)); return null; }
  const attempt = job.state === held ? (job.claim?.attempt || 1) + 1 : 1;
  if (attempt >= 3) { tx.update(ref, needs("stoppedTwice", job)); return null; }
  return { until: now + CLAIM_MS, attempt, runId };
}
const expired = (job, state, now) => job.state === state && !(job.claim?.until >= now);

// Returns the job when this run now holds it, or null when there is nothing for it.
export function claimJob(ref, { runId, now = Date.now() }) {
  return db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (!job || !mine(job.ownerEmail) || !TYPES.includes(job.type)) return null;
    const again = expired(job, "working", now);
    if (job.state !== "waiting" && !again) return null;
    // An undo asked for days ago must not run by surprise.
    if (!again && job.type === "undoPublish" && !(now - (job.updatedAt?.toMillis?.() ?? now) <= APPROVAL_MS)) {
      tx.update(ref, needs("oldUndo"));
      return null;
    }
    const claim = await take(tx, ref, job, "working", runId, now);
    if (!claim) return null;
    const gone = again ? {} : Object.fromEntries(
      ["reason", "preview", "previewHash", "approvedHash", "approvedAt", "approvedReviewRev", "progress"].map((k) => [k, FieldValue.delete()]));
    if (!again && job.type === "checkAll") tx.delete(reviewRef(ref.id)); // the old table goes with the old check
    tx.update(ref, { ...gone, state: "working", claim, updatedAt: stamp() });
    return { ...job, claim };
  });
}

// An approved job, about to go out. Only the exact preview that was approved is
// sent. The move to "sending" is in the same transaction as these checks, so a
// cancel and a send cannot both win.
export function claimSend(ref, { runId, now = Date.now() }) {
  return db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (!job || !mine(job.ownerEmail) || !SENDABLE.includes(job.type)) return null;
    if (job.state !== "approved" && !expired(job, "sending", now)) return null;
    if (!job.previewHash || job.approvedHash !== job.previewHash || hashOf(job.preview) !== job.previewHash) {
      tx.update(ref, needs("changed", job));
      return null;
    }
    // A laptop that wakes days later must not post by surprise.
    if (job.state === "approved" && !(now - (job.approvedAt?.toMillis?.() || 0) <= APPROVAL_MS)) {
      tx.update(ref, needs("old", job));
      return null;
    }
    // Once "publishing" is marked, some scores are out: finish the rest whatever changed.
    if (job.type === "checkAll" && !job.step) {
      const review = (await tx.get(reviewRef(ref.id))).data();
      if (!review || review.rev !== job.approvedReviewRev) { tx.update(ref, needs("tableChanged", job)); return null; }
      if (!(now - job.preview.checkedAt < CHECK_MS)) { tx.update(ref, needs("oldCheck", job)); return null; }
    }
    const claim = await take(tx, ref, job, "sending", runId, now);
    if (!claim) return null;
    tx.update(ref, {
      state: "sending", claim, reason: FieldValue.delete(),
      sendStartedAt: job.sendStartedAt || stamp(), updatedAt: stamp(),
    });
    return { ...job, claim };
  });
}

// Only the run that still holds the claim may write, so a late helper cannot
// overwrite a newer one.
function ifHeld(ref, runId, states, change) {
  return db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (!states.includes(job?.state) || job.claim?.runId !== runId) return false;
    tx.update(ref, change);
    return true;
  });
}
const ANY_RUN = ["working", "sending"];
export const renewClaim = (ref, runId, now = Date.now()) => ifHeld(ref, runId, ANY_RUN, { "claim.until": now + CLAIM_MS, updatedAt: stamp() });
// A preview that can be sent carries its hash, which the approval must name.
// The review table appears in the same transaction as "ready", or not at all.
export function finishReady(ref, runId, preview, type, review) {
  return db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (job?.state !== "working" || job.claim?.runId !== runId) return false;
    if (review) tx.set(reviewRef(ref.id), { ...review, updatedAt: stamp() });
    tx.update(ref, {
      state: "ready", preview, ...(SENDABLE.includes(type) && { previewHash: hashOf(preview) }),
      claim: FieldValue.delete(), progress: FieldValue.delete(), updatedAt: stamp(),
    });
    return true;
  });
}
// A send that stopped before there was a post has put nothing in front of
// learners, so ian may cancel it or make a new version again.
export function finishNeeds(ref, runId, reason) {
  return db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (!ANY_RUN.includes(job?.state) || job.claim?.runId !== runId) return false;
    const unposted = job.state === "sending" && (job.type === "checkAll"
      ? !job.step // no score has gone out before "publishing" is marked
      : !(await tx.get(db.collection("assignments").doc(ref.id))).exists);
    const reset = unposted ? { sendStartedAt: FieldValue.delete(), step: FieldValue.delete(), result: FieldValue.delete() } : {};
    tx.update(ref, { ...needs(REASONS[reason] ? reason : "error"), ...reset });
    return true;
  });
}
const resultFields = (result) => Object.fromEntries(Object.entries(result || {}).map(([k, v]) => [`result.${k}`, v]));
export const saveStep = (ref, runId, step, result) =>
  ifHeld(ref, runId, ["sending"], { step, ...resultFields(result), updatedAt: stamp() });
// The chat message is sent by hand, so a finished post starts as "not sent".
// A finished check can be undone, and its table of names and scores is deleted.
export function finishDone(ref, runId, result) {
  return db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (job?.state !== "sending" || job.claim?.runId !== runId) return false;
    const check = job.type === "checkAll";
    if (check) tx.delete(reviewRef(ref.id));
    tx.update(ref, {
      state: "done", ...(check ? { undoable: result?.published > 0 } : { chatSent: false }),
      ...resultFields(result), claim: FieldValue.delete(), updatedAt: stamp(),
    });
    return true;
  });
}
export function finishUndo(ref, runId, result, targetRef) {
  return db.runTransaction(async (tx) => {
    const job = (await tx.get(ref)).data();
    if (job?.state !== "working" || job.claim?.runId !== runId) return false;
    tx.update(ref, { state: "done", ...resultFields(result), claim: FieldValue.delete(), updatedAt: stamp() });
    tx.update(targetRef, { undoable: false, "result.undoneBy": ref.id, updatedAt: stamp() });
    return true;
  });
}
// Not `step`: the page reads that as "something went out".
export const saveProgress = (ref, runId, done, total) =>
  ifHeld(ref, runId, ["working"], { progress: { done, total }, updatedAt: stamp() });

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

// One job from claim to its end: making goes to ready, sending goes to done,
// and either can stop at needs. `at(name)` marks the steps; a test throws there
// to stand in for a crash, which leaves everything as it was.
export async function runJob(ref, { handlers, senders = {}, jobsDir, runId, now = Date.now(), at = () => {} }) {
  const dir = jobFolder(jobsDir, ref.id);
  if (!dir) return "skipped";
  const sending = ["approved", "sending"].includes((await ref.get()).data()?.state);
  const claimed = await (sending ? claimSend : claimJob)(ref, { runId, now });
  if (!claimed) return "skipped";
  const job = { ...claimed, id: ref.id };
  let crashed = null;
  // `crash` tells a handler's own catch to let the test's stand-in for a power cut through.
  const mark = (name) => { try { at(name); } catch (e) { crashed = e; e.crash = true; throw e; } };
  mark("claimed");
  const handler = (sending ? senders : handlers)[job.type];
  if (!handler) { await finishNeeds(ref, runId, "notSupported"); return "needs"; }
  if (job.claim.attempt === 1) remove(dir); // "Try again" starts clean
  mkdirSync(dir, { recursive: true });
  mark("folder");
  const renew = setInterval(() => { renewClaim(ref, runId).catch(() => {}); }, 5 * 60000);
  const save = async (step, result) => {
    if (!(await saveStep(ref, runId, step, result))) throw new Error("The claim was lost.");
  };
  let told = 0;
  const progress = async (done, total) => {
    if (Date.now() - told < 30000) return;
    told = Date.now();
    await saveProgress(ref, runId, done, total);
  };
  let result;
  try {
    result = await handler(job, { dir, at: mark, save, progress });
  } catch (e) {
    if (e === crashed) throw e;
    result = { needs: sending ? "sendError" : "error" };
  } finally {
    clearInterval(renew);
  }
  mark(sending ? "beforeDone" : "beforeReady");
  const state = result.needs ? "needs" : sending || result.undone ? "done" : "ready";
  if (result.needs) await finishNeeds(ref, runId, result.needs);
  else if (sending) await finishDone(ref, runId, result.result);
  else if (result.undone) await finishUndo(ref, runId, result.undone, db.collection("agentJobs").doc(result.target));
  else await finishReady(ref, runId, result.preview, job.type, result.review);
  mark(sending ? "afterDone" : "afterReady");
  if (!result.needs) result.cleanup?.(); // only once the job is saved as finished
  remove(dir);
  return state;
}
