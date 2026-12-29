// Requests to the laptop helper (agentJobs) as the page sees them. Only the
// planner imports this, so nobody but the owner downloads it.
import { db } from "./firebase-config.js";
import {
  collection, doc, onSnapshot, query, runTransaction, serverTimestamp, where,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const UNFINISHED = ["waiting", "working", "ready", "needs", "approved", "sending"];
const OFFLINE_MS = 11 * 60000; // the helper says "awake" every 5 minutes

const jobDoc = (id) => doc(db, "agentJobs", id);

export const newJobId = () => doc(collection(db, "agentJobs")).id;

const fresh = ({ ownerEmail, uid, type, sectionId, dayId, params }) => ({
  ownerEmail, uid, type, sectionId, params, ...(dayId && { dayId }), state: "waiting",
  createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
});

// Does nothing when the job already exists, so a double tap makes one job.
export function createJob(id, job) {
  return runTransaction(db, async (tx) => {
    if ((await tx.get(jobDoc(id))).exists()) return false;
    tx.set(jobDoc(id), fresh(job));
    return true;
  });
}

// "New version": the old job is cancelled and a new one made, together.
export function reviseJob(oldId, newId, job) {
  return runTransaction(db, async (tx) => {
    if ((await tx.get(jobDoc(newId))).exists()) return false;
    tx.update(jobDoc(oldId), { state: "cancelled", updatedAt: serverTimestamp() });
    tx.set(jobDoc(newId), fresh(job));
    return true;
  });
}

// Approves exactly the preview that was on screen. A second tap, or another
// screen that already approved it, changes nothing.
export function approveJob(id, hash) {
  return runTransaction(db, async (tx) => {
    const job = (await tx.get(jobDoc(id))).data();
    if (!["ready", "needs"].includes(job?.state)) return false;
    if (job.previewHash !== hash) throw new Error("preview-changed");
    tx.update(jobDoc(id), { state: "approved", approvedHash: hash, approvedAt: serverTimestamp(), updatedAt: serverTimestamp() });
    return true;
  });
}

export const markChatSent = (id) => runTransaction(db, async (tx) => {
  tx.update(jobDoc(id), { chatSent: true, updatedAt: serverTimestamp() });
});

// Unfinished jobs of one class, newest first. Returns the stop function.
export function watchJobs({ ownerEmail, sectionId }, onJobs, onError) {
  const q = query(collection(db, "agentJobs"),
    where("ownerEmail", "==", ownerEmail), where("sectionId", "==", sectionId), where("state", "in", UNFINISHED));
  const at = (job) => job.createdAt?.toMillis?.() ?? Infinity; // not yet stamped = just made
  return onSnapshot(q, (snap) => onJobs(snap.docs.map((d) => ({ ...d.data(), id: d.id })).sort((a, b) => at(b) - at(a))), onError);
}

// Posted items of one class whose chat message ian has not marked as sent.
export function watchUnsent({ ownerEmail, sectionId }, onJobs, onError) {
  const q = query(collection(db, "agentJobs"),
    where("ownerEmail", "==", ownerEmail), where("sectionId", "==", sectionId), where("chatSent", "==", false));
  return onSnapshot(q, (snap) => onJobs(snap.docs.map((d) => ({ ...d.data(), id: d.id }))), onError);
}

export function watchStatus(ownerEmail, onSeen) {
  return onSnapshot(doc(db, "agentStatus", ownerEmail),
    (snap) => onSeen(snap.data()?.lastSeen?.toMillis?.() || 0), () => onSeen(0));
}

const move = (id, state) => runTransaction(db, async (tx) => {
  tx.update(jobDoc(id), { state, updatedAt: serverTimestamp() });
});
export const cancelJob = (id) => move(id, "cancelled");
export const retryJob = (id) => move(id, "waiting");

export const helperOffline = (lastSeenMs, now = Date.now()) => !lastSeenMs || now - lastSeenMs > OFFLINE_MS;

export function jobText(job, offline, lastSeen = "") {
  const away = `Laptop offline. ${lastSeen ? `Last seen ${lastSeen}.` : "It has not been seen yet."}`;
  if (job.state === "waiting") return offline ? away : "In line.";
  if (job.state === "working" && offline) return `${away} The job goes on when it is back.`;
  const item = job.type === "makeItem";
  if (job.state === "working") return item ? "Working. The laptop is making the files." : "Working. The laptop is splitting the file into days.";
  if (job.state === "ready") return item ? "Check it, then press Send." : "Check the day split, then save.";
  if (job.state === "approved") return offline ? away : "Send is in line.";
  if (job.state === "sending") return offline ? `${away} Sending goes on when it is back.` : "Sending.";
  if (job.state === "needs") return `Needs you. ${job.reason || "The job stopped."}`;
  return "";
}
