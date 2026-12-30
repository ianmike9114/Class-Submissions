// "Check all": start a check, show the table, publish it and undo it. The laptop
// helper does the work; this screen only reads its jobs and approves them. Loaded
// only for the owner, when he presses the button.
import { auth } from "./firebase-config.js";
import { escAttr as esc } from "./shared.js?v=5";
import {
  newJobId, createJob, watchJobs, watchJob, watchReview, watchUndoable, watchStatus, saveReview,
  approveCheck, cancelCheck, recheck, cancelJob, retryJob, helperOffline, jobText,
} from "./agent-jobs.js?v=4";

const CHECK_MS = 24 * 3600000;
const when = (ms) => new Date(ms).toLocaleString("en-PH", { dateStyle: "medium", timeStyle: "short" });
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// What the teacher can change, to tell our own save from another screen's.
const signature = (rows) => JSON.stringify((rows || []).map((r) => [r.id, r.score, r.feedback, r.action]));
const badScore = (r) => r.action === "publish" && !(typeof r.score === "number" && r.score >= 0 && r.score <= r.max);

export function mountReview(host, { ownerEmail, sectionId, onBack, onScoresChanged }) {
  const w = {
    id: newJobId(), jobs: null, undoable: [], followed: null, followId: "", stopFollow: null,
    review: null, stopReview: null, reviewId: "", rows: [], rev: 0, mine: new Map(), loads: 0, queue: Promise.resolve(),
    dirty: false, failed: false, saves: 0, seen: 0, drawn: "", message: "", unfinished: new Set(),
  };
  let alive = true;
  host.innerHTML = `<div class="planner-head"><h3>Check all</h3>
      <button type="button" class="secondary planner-btn" id="review-back">← Back</button></div>
    <p class="muted">Learners see nothing until you publish.</p>
    <p id="review-message" class="planner-message" role="status"></p>
    <div id="review-body">Loading…</div>`;
  const body = host.querySelector("#review-body");
  const $ = (sel) => body.querySelector(sel);
  // Said at the top and beside the buttons: a long table puts them screens apart.
  const say = (text) => {
    w.message = text;
    host.querySelector("#review-message").textContent = text;
    const near = $("#review-note");
    if (near) near.textContent = text;
  };
  host.querySelector("#review-back").onclick = () => {
    if ((w.dirty || w.saves || w.failed) && !confirm("Leave without saving your last change?")) return;
    onBack();
  };

  const broken = (err) => {
    console.error(err);
    if (alive) body.innerHTML = '<p class="muted">Couldn\'t check the laptop jobs. Press Back and try again.</p>';
  };
  const stops = [
    watchJobs({ ownerEmail, sectionId }, (jobs) => {
      w.jobs = jobs.filter((j) => j.type === "checkAll" || j.type === "undoPublish");
      if (w.jobs[0]) follow(w.jobs[0].id);
      draw();
    }, broken),
    watchUndoable({ ownerEmail, sectionId }, (jobs) => { w.undoable = jobs; draw(); }, broken),
    watchStatus(ownerEmail, (seen) => { w.seen = seen; draw(); }),
  ];
  const timer = setInterval(draw, 60000); // "offline" and "too old" come with time

  // Stays on one job after it finishes, to show what happened.
  function follow(id) {
    if (w.followId === id) return;
    w.stopFollow?.();
    w.followId = id;
    w.followed = null;
    w.stopFollow = watchJob(id, (job) => {
      w.followed = job;
      if (job && !["done", "cancelled"].includes(job.state)) w.unfinished.add(id);
      else if (job?.state === "done" && w.unfinished.delete(id)) onScoresChanged?.();
      draw();
    }, broken);
  }

  function current() {
    if (w.jobs?.[0]) return w.jobs[0];
    return w.followed?.state === "done" ? w.followed : null;
  }

  function followReview(job) {
    const id = job?.type === "checkAll" && ["ready", "needs", "approved"].includes(job.state) ? job.id : "";
    if (w.reviewId === id) return;
    w.stopReview?.();
    Object.assign(w, { reviewId: id, review: null, stopReview: null, rows: [], rev: 0, mine: new Map(), dirty: false, failed: false });
    if (!id) return;
    w.stopReview = watchReview(id, (review) => {
      // Our own save coming back, maybe after a newer one was typed: the screen is already ahead of it.
      if (review && w.mine.get(review.rev) === signature(review.rows)) { w.review = review; return; }
      if (w.rev && review && review.rev !== w.rev) {
        say(`The table changed on another screen. Check it again.${w.dirty ? " What you typed last was not saved." : ""}`);
      }
      load(review);
    }, broken);
  }

  function load(review) {
    w.loads++;
    w.mine.clear();
    w.review = review || false;
    w.rows = (review?.rows || []).map((r) => ({ ...r }));
    w.rev = review?.rev || 0;
    w.dirty = w.failed = false;
    w.drawn = "";
    draw();
  }

  // One action button: a second tap does nothing, and a refusal is said in words.
  function act(sel, run, refusal) {
    const button = $(sel);
    if (!button) return;
    button.onclick = async () => {
      button.disabled = true;
      try { say(""); await run(); } catch (err) {
        console.error(err);
        say(err?.message === "review-changed" ? "The table changed on another screen. Check it again."
          : err?.message === "preview-changed" ? "This check changed. Look at it again." : refusal);
        w.drawn = "";
        draw();
      }
      button.disabled = false;
    };
  }

  const startJob = async (type, params) => {
    const id = w.id;
    await createJob(id, { ownerEmail, uid: auth.currentUser.uid, type, sectionId, params });
    w.id = newJobId();
  };

  function draw() {
    if (!alive || !w.jobs) return;
    const job = current();
    followReview(job);
    const offline = helperOffline(w.seen, Date.now());
    const text = job ? jobText(job, offline, w.seen ? when(w.seen) : "") : "";
    const old = !!job?.preview && !(Date.now() - job.preview.checkedAt < CHECK_MS);
    // Redrawn only when what it says changes, so typing is never wiped.
    const key = JSON.stringify([job?.id, job?.state, text, old, job?.progress, job?.result, job?.undoable,
      w.review === null, !job && w.undoable.map((j) => j.id)]);
    if (key === w.drawn) return;
    w.drawn = key;
    if (!job) return drawStart();
    if (job.state === "done") { drawDone(job); return focusState(); }
    if (job.type === "checkAll" && ["ready", "needs", "approved"].includes(job.state)) { drawTable(job, text, old); return focusState(); }
    const progress = job.state === "working" && job.progress ? ` Checked ${job.progress.done} of ${job.progress.total}.` : "";
    body.innerHTML = `<p id="review-state" role="status" tabindex="-1">${esc(text + progress)}</p><div class="planner-actions">
      ${job.state === "needs" ? '<button type="button" class="planner-btn" id="review-retry">Try again</button>' : ""}
      ${["waiting", "needs"].includes(job.state) && !job.sendStartedAt && !job.step ? '<button type="button" class="secondary planner-btn" id="review-cancel">Cancel</button>' : ""}</div>`;
    act("#review-retry", () => retryJob(job.id), "It cannot be tried again.");
    act("#review-cancel", () => (job.type === "checkAll" ? cancelCheck(job.id) : cancelJob(job.id)), "It already started.");
    focusState();
  }

  // After a redraw took the focused button away, a screen reader starts at what happened.
  function focusState() {
    if (document.activeElement === document.body) $("#review-state")?.focus({ preventScroll: true });
  }

  const undoButtons = () => w.undoable.map((j) => `<button type="button" class="secondary planner-btn" data-undo="${esc(j.id)}">Undo this publish (${plural(j.result?.published || 0, "score")}, ${esc(when(j.updatedAt?.toMillis?.() || Date.now()))})</button>`).join("");
  function wireUndo() {
    body.querySelectorAll("[data-undo]").forEach((button) => {
      act(`[data-undo="${button.dataset.undo}"]`, async () => {
        if (!confirm("Take back the scores from this publish? Learners will see their work as pending again.")) return;
        await startJob("undoPublish", { jobId: button.dataset.undo });
      }, "The undo could not be asked for.");
    });
  }

  function drawStart() {
    body.innerHTML = `<p>Checks the pending work of this class by the completion rule. You see a table first.</p>
      <div class="planner-actions"><button type="button" class="planner-btn" id="review-start">Start the check</button>${undoButtons()}</div>`;
    act("#review-start", () => startJob("checkAll", {}), "The check could not be started.");
    wireUndo();
  }

  function drawDone(job) {
    const r = job.result || {};
    const undo = job.type === "undoPublish";
    // A check closed by the clean-up has only the published count: show what is known.
    const text = undo
      ? `Undo finished.${r.changed ? ` Left as is: ${plural(r.changed, "score")} changed after publishing.` : ""}`
      : [`Published ${r.published || 0}.`, r.skipped !== undefined && `Skipped ${r.skipped}.`,
        r.changed !== undefined && `Changed after the check, left pending: ${r.changed}.`,
        r.notPublished && `Not published: ${r.notPublished}.`].filter(Boolean).join(" ");
    body.innerHTML = `<p id="review-state" role="status" tabindex="-1">${esc(text)}</p><div class="planner-actions">${undo ? "" : undoButtons()}
      <button type="button" class="secondary planner-btn" id="review-close">Close</button></div>`;
    act("#review-close", () => { w.stopFollow?.(); Object.assign(w, { followId: "", followed: null, stopFollow: null }); w.drawn = ""; draw(); }, "");
    wireUndo();
  }

  function rowHtml(r, i, editable) {
    if (r.locked) return `<div class="planner-row" data-row="${i}"><p class="planner-wide">${esc(r.reason)}</p></div>`;
    const off = editable ? "" : " disabled";
    return `<div class="planner-row" data-row="${i}" role="group" aria-label="${esc(r.name || "Learner")}">
      <p class="planner-wide"><strong>${esc(r.name || "Learner")}</strong> · ${r.total ? `${r.done} of ${r.total} done` : "not counted"}${r.reason ? ` · ${esc(r.reason)}` : ""}${r.note ? `<br />${esc(r.note)}` : ""}</p>
      <label>Score (of ${esc(r.max)})<input type="number" inputmode="decimal" data-field="score" min="0" max="${esc(r.max)}" value="${esc(r.score ?? "")}"${off} /></label>
      <label>Action<select data-field="action"${off}><option value="publish"${r.action === "publish" ? " selected" : ""}>Publish</option><option value="skip"${r.action === "skip" ? " selected" : ""}>Skip (stays pending)</option></select></label>
      <label class="planner-wide">Feedback<textarea data-field="feedback" maxlength="500"${off}>${esc(r.feedback)}</textarea></label>
    </div>`;
  }

  function drawTable(job, text, old) {
    if (w.review === null) { body.innerHTML = '<p class="muted">Loading the table…</p>'; return; }
    const sent = !!(job.sendStartedAt || job.step);
    const editable = job.state === "ready" && !old;
    const activities = w.review?.activities || [];
    const groups = activities.map((a) => {
      const rows = w.rows.map((r, i) => (r.activityId === a.id ? rowHtml(r, i, editable) : "")).join("");
      return rows && `<h4>${esc(a.title || "Activity")}</h4>${rows}`;
    }).join("");
    const empty = job.state === "ready" && !w.rows.length;
    body.innerHTML = `<p id="review-state" role="status" tabindex="-1">${esc(empty ? "No work is waiting." : text)}</p>
      ${job.preview?.more ? '<p class="muted">There is more work than one check holds. Run Check all again after publishing.</p>' : ""}
      ${old && !sent ? '<p class="muted">This check is more than 24 hours old.</p>' : ""}
      ${groups}
      <p id="review-note" class="planner-message">${esc(w.message)}</p>
      <p id="review-fix" class="planner-error" role="alert" hidden></p>
      <div class="planner-actions">
        ${job.state === "ready" && !old && !empty ? '<button type="button" class="planner-btn" id="review-publish">Publish</button>' : ""}
        ${old && !sent && job.state !== "approved" ? '<button type="button" class="planner-btn" id="review-again">Check again</button>' : ""}
        ${job.state === "needs" && (sent || !old) ? '<button type="button" class="planner-btn" id="review-retry">Try again</button>' : ""}
        ${!sent ? `<button type="button" class="secondary planner-btn" id="review-cancel">${empty ? "Close" : "Cancel"}</button>` : ""}
      </div>`;

    const label = () => {
      const button = $("#review-publish");
      if (!button) return;
      const count = w.rows.filter((r) => r.action === "publish" && !r.locked).length;
      button.textContent = `Publish ${plural(count, "score")}`;
      const bad = w.rows.map((r, i) => (!r.locked && badScore(r) ? i : -1)).filter((i) => i >= 0);
      button.disabled = !count || w.failed || bad.length > 0;
      body.querySelectorAll('[data-field="score"]').forEach((input) => {
        input.setAttribute("aria-invalid", String(bad.includes(Number(input.closest("[data-row]").dataset.row))));
      });
      const fix = $("#review-fix");
      fix.hidden = !bad.length;
      fix.textContent = bad.length
        ? `${plural(bad.length, "score")} to fix before publishing: ${bad.map((i) => `${w.rows[i].name} (0 to ${w.rows[i].max})`).join(", ")}.` : "";
    };
    label();
    body.querySelectorAll("[data-row]").forEach((box) => box.querySelectorAll("[data-field]").forEach((input) => {
      input.onchange = () => {
        const row = w.rows[Number(box.dataset.row)];
        const field = input.dataset.field;
        row[field] = field !== "score" ? input.value : input.value.trim() === "" ? null : Number(input.value);
        save();
        label();
      };
    }));
    // One save at a time, each with the table's number from the one before.
    function save() {
      w.dirty = true;
      w.saves++;
      const id = job.id;
      w.queue = w.queue.then(async () => {
        if (w.reviewId !== id || !w.dirty) return;
        w.dirty = false;
        const rows = w.rows.map((r) => ({ ...r }));
        const next = w.rev + 1;
        w.mine.set(next, signature(rows));
        try {
          await saveReview(id, next - 1, rows);
          w.rev = Math.max(w.rev, next); // never behind a table already loaded
          w.failed = false;
          say("Saved.");
        } catch (err) {
          console.error(err);
          w.mine.delete(next);
          // A newer table replaces these rows, so there is nothing of ours left to block Publish.
          w.failed = err?.message !== "review-changed";
          say(err?.message === "review-changed" ? "The table changed on another screen. Check it again. What you typed last was not saved."
            : "Couldn't save your change. Check your connection, then change it again.");
          // The other screen saved the same rows first: take its number.
          if (w.review && w.review.rev > w.rev) load(w.review);
        }
        label();
      }).finally(() => { w.saves--; });
    }
    act("#review-publish", async () => {
      const loads = w.loads;
      await w.queue;
      if (w.failed || w.loads !== loads) return; // never approve a table he has not seen
      const out = w.rows.filter((r) => r.action === "publish" && !r.locked);
      const zero = out.filter((r) => r.score === 0).length;
      if (!confirm(`Publish ${plural(out.length, "score")}?${zero ? ` ${zero} of them ${zero === 1 ? "is" : "are"} 0.` : ""} Learners will see them.`)) return;
      await approveCheck(job.id, job.previewHash, w.rev);
    }, "It was not accepted. Check the table again.");
    act("#review-retry", () => (sent || (w.review && job.previewHash) ? approveCheck(job.id, job.previewHash, w.rev) : retryJob(job.id)), "It cannot be tried again.");
    act("#review-again", async () => {
      await recheck(job.id, w.id, { ownerEmail, uid: auth.currentUser.uid, type: "checkAll", sectionId, params: {} });
      w.id = newJobId();
    }, "A new check could not be started.");
    act("#review-cancel", () => cancelCheck(job.id), "It already started.");
  }

  return {
    destroy() {
      alive = false;
      clearInterval(timer);
      stops.forEach((stop) => stop());
      w.stopFollow?.();
      w.stopReview?.();
      host.innerHTML = "";
    },
  };
}
