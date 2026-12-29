// The laptop helper: waits for the owner's jobs and does one at a time.
// Start it with `npm run helper`. Logs hold ids, types and states only.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { checkThisComputer, report } from "./doctor.mjs";
import { takeLock } from "./lock.mjs";
import { isMain } from "../lms-agent/cli.mjs";

export const VERSION = 2;
const BEAT_MS = 5 * 60000;

const log = (...parts) => console.log(new Date().toISOString(), ...parts);

export async function startHelper({ jobsDir, handlers, senders = {}, tidy = null, say = log, retryMs = 60000, pollMs = 60000 }) {
  // Imported here, so a missing setting is reported by the check, not thrown.
  const { db, FieldValue, OWNER_EMAIL } = await import("../lms-agent/admin.mjs");
  const jobs = await import("./jobs.mjs");
  mkdirSync(jobsDir, { recursive: true });
  jobs.cleanFolders(jobsDir);
  let held = []; // the latest unfinished jobs from the listener
  let busy = false;
  let stopped = false;
  let unsubscribe = () => {};
  let retry = null;

  async function work() {
    if (busy || stopped) return;
    busy = true;
    try {
      const now = Date.now();
      const next = held
        .filter((d) => ["waiting", "approved"].includes(d.data().state) || !(d.data().claim?.until >= now))
        .sort((a, b) => (a.data().createdAt?.toMillis?.() || 0) - (b.data().createdAt?.toMillis?.() || 0));
      for (const d of next) {
        if (stopped) break;
        const state = await jobs.runJob(d.ref, { handlers, senders, jobsDir, runId: randomUUID() });
        if (state !== "skipped") say(d.id, d.data().type, state);
      }
    } catch (e) {
      say("error", e.code || e.name);
    } finally {
      busy = false;
    }
  }

  // Clearing old tables and folders never runs beside a job.
  async function clean() {
    if (!tidy || busy || stopped) return;
    busy = true;
    try { await tidy(); }
    catch (e) { say("cleanup failed", e.code || e.name); }
    finally { busy = false; }
    await work();
  }

  function listen() {
    unsubscribe = db.collection("agentJobs")
      .where("ownerEmail", "==", OWNER_EMAIL).where("state", "in", ["waiting", "working", "approved", "sending"])
      .onSnapshot((snap) => { held = snap.docs; work(); }, (e) => {
        say("listener stopped", e.code || e.name);
        retry = setTimeout(listen, retryMs);
      });
  }

  const beat = () => db.collection("agentStatus").doc(OWNER_EMAIL)
    .set({ lastSeen: FieldValue.serverTimestamp(), version: VERSION })
    .catch((e) => say("status not written", e.code || e.name));
  await beat();
  await clean();
  listen();
  const timers = [setInterval(beat, BEAT_MS), setInterval(work, pollMs), setInterval(clean, 3600000)]; // the second picks up expired claims
  say("helper started");

  return () => {
    stopped = true;
    unsubscribe();
    clearTimeout(retry);
    timers.forEach(clearInterval);
  };
}

if (isMain(import.meta.url)) {
  const results = checkThisComputer();
  if (results.some((r) => r.required && !r.ok)) {
    console.log(report(results));
    console.log("The helper did not start. Fix the lines above, then run it again.");
    process.exit(1);
  }
  const release = takeLock(process.env.LMS_HELPER_DIR);
  if (!release) {
    console.log("Another helper is already running.");
    process.exit(1);
  }
  const { splitBow } = await import("./split-bow.mjs");
  const { makeItem, sendItem } = await import("./item-job.mjs");
  const { checkAll, publishCheck, undoPublish } = await import("./check-job.mjs");
  const { sweep } = await import("./sweep.mjs");
  const [jobsDir, checksDir, undoDir] = ["jobs", "checks", "undo"].map((d) => join(process.env.LMS_HELPER_DIR, d));
  const stop = await startHelper({
    jobsDir,
    handlers: { splitBow: splitBow(), makeItem: makeItem(), checkAll: checkAll({ checksDir }), undoPublish: undoPublish({ undoDir }) },
    senders: { makeItem: sendItem(), checkAll: publishCheck({ checksDir, undoDir }) },
    tidy: () => sweep({ jobsDir, checksDir, undoDir }),
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => { stop(); release(); process.exit(0); });
  }
}
