// Lesson Planner card on a class page. teacher.js imports this only for the
// site owner viewing their own class, so nobody else downloads it or reads
// lessonPlans. All date rules live in lesson-plan.js.
import { auth, db } from "./firebase-config.js";
import {
  doc, getDoc, runTransaction, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { escAttr as esc } from "./shared.js?v=5";
import {
  todayPH, addDays, weekdayOf, emptyPlan, proposeDates, postsForDay, dayStatus, behindDays,
  noClassMoves, applyNoClass, validateRows, mergeRows,
} from "./lesson-plan.js?v=2";
import { readBow } from "./bow-reader.js?v=3";
import {
  newJobId, createJob, watchJobs, watchStatus, cancelJob, retryJob, helperOffline, jobText,
} from "./agent-jobs.js?v=4";
import { itemDialog } from "./planner-item.js?v=4";

const FIELDS = ["ownerEmail", "sectionId", "term", "schoolYear", "termStart", "termEnd", "classDays", "noClass", "days"];
const WEEKDAYS = [["Mon", 1], ["Tue", 2], ["Wed", 3], ["Thu", 4], ["Fri", 5], ["Sat", 6], ["Sun", 0]];
const STATUS = {
  posted: ["✓", "Posted"], taught: ["✓", "Taught"], behind: ["!", "Behind"], notmade: ["○", "Not made yet"],
};
const MAX_DAYS = 300;

const showDate = (date) => (date
  ? new Date(date + "T00:00:00Z").toLocaleDateString("en-PH", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })
  : "No date yet");
const label = (d) => `Week ${d.week} Day ${d.day}`;
const byWeekDay = (a, b) => a.week - b.week || a.day - b.day;

export function mountPlanner(host, { ownerEmail, sectionId, term, schoolYear, posts = null, openPost, onPlan, onScoresChanged }) {
  const ref = doc(db, "lessonPlans", sectionId);
  let alive = true;
  let plan = null; // null until loaded
  let view = "cards";
  let queue = Promise.resolve(); // saves run one after another
  let dialog = null;
  let message = "";
  const open = new Map(); // week -> open, as the teacher left it
  let watching = null; // the Add plan screen's listeners
  let review = null; // the Check all screen

  const $ = (sel, root = host) => root.querySelector(sel);

  async function load() {
    const snap = await getDoc(ref);
    if (!alive) return; // the teacher is already on another class
    plan = snap.exists() ? snap.data() : emptyPlan({ ownerEmail, sectionId, term, schoolYear });
    onPlan?.(plan);
  }

  async function start() {
    host.innerHTML = '<p class="muted">Loading the lesson plan…</p>';
    try {
      await load();
    } catch (err) {
      if (!alive) return;
      if (err?.code === "permission-denied") {
        host.innerHTML = '<p class="muted">The planner is not switched on yet.</p>';
        return;
      }
      host.innerHTML = '<p class="muted">Couldn\'t load the lesson plan.</p><button type="button" class="secondary planner-btn" id="planner-retry">Try again</button>';
      $("#planner-retry").onclick = start;
      return;
    }
    if (alive) render();
  }

  // One write of the whole plan, only if nobody else saved since we read it.
  // Returns false (and says why) when nothing was saved.
  function savePlan(change, jobId) {
    const run = queue.then(() => writePlan(change, jobId));
    queue = run;
    return run;
  }
  async function writePlan(change, jobId) {
    const base = plan;
    try {
      const next = change(base);
      const rev = base.rev + 1;
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if ((snap.exists() ? snap.data().rev : 0) !== base.rev) throw new Error("plan-conflict");
        const job = jobId && await tx.get(doc(db, "agentJobs", jobId));
        if (job && job.data()?.state !== "ready") throw new Error("job-finished");
        if (job) tx.update(job.ref, { state: "done", updatedAt: serverTimestamp() });
        tx.set(ref, { ...Object.fromEntries(FIELDS.map((f) => [f, next[f]])), rev, updatedAt: serverTimestamp() });
      });
      plan = { ...next, rev };
      message = "";
      if (alive) onPlan?.(plan);
      return true;
    } catch (err) {
      // A newer save can reach the rules first, which then refuse this one.
      // The same refusal for the plan we still have is something else.
      const refused = err?.code === "permission-denied";
      if (refused || err?.message === "plan-conflict") await load().catch(() => {});
      message = err?.message === "plan-conflict" || (refused && plan.rev !== base.rev)
        ? "This plan was changed on another screen. The latest is shown, please try again."
        : err?.message === "job-finished" ? "This day split was already saved or cancelled."
        : refused ? "The plan was not accepted, so nothing was saved."
          : "Couldn't save. Check your connection and try again.";
      return false;
    }
  }

  function say() {
    const line = $("#planner-message");
    if (line) line.textContent = message;
  }

  // ---------- day cards ----------
  function render() {
    if (!alive || view !== "cards" || !plan) return;
    const head = `<div class="planner-head"><h3>Lesson plan</h3><div class="planner-actions">
        <button type="button" class="planner-btn" id="planner-add">Add plan</button>
        <button type="button" class="secondary planner-btn" id="planner-check">Check all</button>
        <button type="button" class="secondary planner-btn" id="planner-schedule">Class schedule</button>
        <button type="button" class="secondary planner-btn" id="planner-noclass">No class</button>
        ${plan.days.some((d) => !d.date) && plan.termStart && plan.classDays.length
          ? '<button type="button" class="secondary planner-btn" id="planner-fill-dates">Set dates for lessons without one</button>' : ""}
      </div></div>
      <p id="planner-message" class="planner-message" role="status">${esc(message)}</p>`;
    let body;
    if (!posts) body = '<p class="muted">Loading posts…</p>';
    else if (!plan.days.length) {
      body = '<p class="muted" id="planner-empty">No lesson plan yet. Press Add plan to type your lessons. Set the class schedule to get dates.</p>';
    } else body = cardsHtml();
    host.innerHTML = head + body;
    wire();
  }

  function cardsHtml() {
    const today = todayPH();
    const late = behindDays(plan, posts, today);
    const lateIds = new Set(late.map((d) => d.id));
    const days = [...plan.days].sort(byWeekDay);
    const weeks = [...new Set(days.map((d) => d.week))];
    // This week: a lesson dated Monday to Sunday around today, else the next one.
    const monday = addDays(today, -((weekdayOf(today) + 6) % 7));
    const current = (days.find((d) => d.date >= monday) || days[0]).week;
    // A No class date shows with the week of the next lesson after it.
    const holidays = new Map();
    const dated = days.filter((d) => d.date).sort((a, b) => a.date.localeCompare(b.date));
    for (const n of plan.noClass) {
      const week = (dated.find((d) => d.date > n.date) || dated.at(-1) || days.at(-1)).week;
      if (!holidays.has(week)) holidays.set(week, []);
      holidays.get(week).push(n);
    }
    const summary = late.length
      ? `<p id="planner-behind" class="planner-behind is-late">! ${late.length} ${late.length === 1 ? "day" : "days"} behind
           <button type="button" class="secondary planner-btn" id="planner-first-late">Show the first</button></p>`
      : '<p id="planner-behind" class="planner-behind">✓ You are on schedule</p>';
    return summary + weeks.map((week) => {
      const mine = days.filter((d) => d.week === week);
      const lateHere = mine.filter((d) => lateIds.has(d.id)).length;
      const isOpen = open.has(week) ? open.get(week) : lateHere > 0 || week === current;
      return `<details class="planner-week" data-week="${week}"${isOpen ? " open" : ""}>
        <summary>Week ${week} <span class="muted">· ${mine.length} ${mine.length === 1 ? "day" : "days"}${lateHere ? ` · ${lateHere} late` : ""}</span></summary>
        ${(holidays.get(week) || []).map((n) => `<p class="planner-noclass-line muted">No class ${esc(showDate(n.date))}${n.reason ? ` (${esc(n.reason)})` : ""}</p>`).join("")}
        ${mine.map((d) => cardHtml(d, today)).join("")}
      </details>`;
    }).join("");
  }

  function cardHtml(d, today) {
    const status = dayStatus(plan, d, posts, today);
    const [icon, word] = STATUS[status];
    const linked = postsForDay(plan, d, posts);
    return `<div class="planner-day" data-day-id="${esc(d.id)}" data-status="${status}" tabindex="-1">
      <div class="planner-day-top"><strong>${label(d)}</strong><span class="planner-badge planner-${status}">${icon} ${word}</span></div>
      <div class="muted">${esc(showDate(d.date))}</div>
      <div class="planner-topic">${esc(d.topic)}</div>
      <div class="muted">${esc(d.competency || "Competency not filled in")}</div>
      <div class="planner-actions">
        ${linked.map((p) => `<button type="button" class="secondary planner-btn" data-planner-post="${esc(p.id)}">Open: ${esc(p.title || "post")}</button>`).join("")}
        ${linked.length ? "" : `<button type="button" class="secondary planner-btn" data-planner-taught="${esc(d.id)}" aria-label="${d.taught ? "Unmark" : "Mark"} ${label(d)} taught">${d.taught ? "Not taught" : "Mark taught"}</button>`}
        <button type="button" class="secondary planner-btn" data-planner-create="${esc(d.id)}" aria-label="Create for ${label(d)}">Create</button>
        <button type="button" class="secondary planner-btn" data-planner-edit="${esc(d.id)}" aria-label="Edit ${label(d)}">Edit</button>
      </div>
    </div>`;
  }

  function wire() {
    host.querySelectorAll(".planner-week").forEach((n) =>
      n.addEventListener("toggle", () => open.set(Number(n.dataset.week), n.open)));
    $("#planner-add").onclick = showAdd;
    $("#planner-check").onclick = showCheck;
    $("#planner-schedule").onclick = scheduleDialog;
    $("#planner-noclass").onclick = noClassDialog;
    const fill = $("#planner-fill-dates");
    if (fill) fill.onclick = async () => {
      await savePlan((p) => ({ ...p, days: proposeDates(p.days, p) }));
      render();
      $("#planner-add")?.focus(); // the button that had focus may be gone
    };
    const first = $("#planner-first-late");
    if (first) first.onclick = () => {
      const day = behindDays(plan, posts, todayPH())[0];
      if (!day) return;
      const week = $(`.planner-week[data-week="${day.week}"]`);
      week.open = true;
      const card = $(`[data-day-id="${day.id}"]`);
      card.scrollIntoView({ block: "center" });
      card.focus();
    };
    host.querySelectorAll("[data-planner-post]").forEach((b) => { b.onclick = () => openPost?.(b.dataset.plannerPost); });
    host.querySelectorAll("[data-planner-taught]").forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.plannerTaught;
        const taught = !plan.days.find((d) => d.id === id).taught;
        b.disabled = true;
        await savePlan((p) => ({ ...p, days: p.days.map((d) => (d.id === id ? { ...d, taught } : d)) }));
        render();
        $(`[data-planner-taught="${id}"]`)?.focus();
      };
    });
    host.querySelectorAll("[data-planner-create]").forEach((b) => {
      b.onclick = () => itemDialog({ day: plan.days.find((d) => d.id === b.dataset.plannerCreate), ownerEmail, sectionId, openDialog });
    });
    host.querySelectorAll("[data-planner-edit]").forEach((b) => { b.onclick = () => editDialog(b.dataset.plannerEdit); });
  }

  // ---------- dialogs ----------
  function closeDialog() {
    dialog?.close();
  }
  function openDialog(id, title, html, opener) {
    closeDialog();
    dialog = document.createElement("dialog");
    dialog.id = id;
    dialog.className = "planner-dialog";
    dialog.setAttribute("aria-labelledby", `${id}-title`);
    dialog.innerHTML = `<h3 id="${id}-title">${esc(title)}</h3>${html}
      <p class="planner-message planner-dialog-message" role="status"></p>`;
    const mine = dialog;
    mine.addEventListener("close", () => {
      mine.remove();
      if (dialog === mine) dialog = null;
      if (opener) $(opener)?.focus(); // the card was redrawn, so find the button again
    });
    document.body.appendChild(mine);
    mine.querySelector("[data-planner-close]")?.addEventListener("click", () => mine.close());
    mine.showModal();
    return mine;
  }
  // Save from a dialog: close on success, otherwise keep what was typed.
  async function saveFrom(box, button, change) {
    button.disabled = true;
    const ok = await savePlan(change);
    button.disabled = false;
    render();
    if (ok) box.close();
    else box.querySelector(".planner-dialog-message").textContent = message;
    return ok;
  }

  function editDialog(id) {
    const day = plan.days.find((d) => d.id === id);
    if (!day) return;
    const box = openDialog("planner-edit-dialog", `Edit ${label(day)}`, `
      <label for="planner-edit-date">Date</label><input type="date" id="planner-edit-date" value="${esc(day.date)}" />
      <label for="planner-edit-topic">Topic</label><input id="planner-edit-topic" maxlength="200" value="${esc(day.topic)}" />
      <label for="planner-edit-competency">Competency</label><textarea id="planner-edit-competency" maxlength="500">${esc(day.competency)}</textarea>
      <div class="planner-actions">
        <button type="button" class="planner-btn" id="planner-edit-save">Save</button>
        <button type="button" class="secondary planner-btn" data-planner-close>Cancel</button>
        <button type="button" class="secondary planner-btn" id="planner-edit-remove">Remove day</button>
      </div>`, `[data-planner-edit="${id}"]`);
    const note = box.querySelector(".planner-dialog-message");
    box.querySelector("#planner-edit-save").onclick = (e) => {
      const fields = {
        date: box.querySelector("#planner-edit-date").value,
        topic: box.querySelector("#planner-edit-topic").value.trim(),
        competency: box.querySelector("#planner-edit-competency").value.trim(),
      };
      if (!fields.topic) { note.textContent = "Type the topic."; return; }
      saveFrom(box, e.target, (p) => ({ ...p, days: p.days.map((d) => (d.id === id ? { ...d, ...fields } : d)) }));
    };
    box.querySelector("#planner-edit-remove").onclick = (e) => {
      if (postsForDay(plan, day, posts || []).length) { note.textContent = "Change those posts first."; return; }
      if (!confirm(`Remove ${label(day)} from the plan?`)) return;
      saveFrom(box, e.target, (p) => ({ ...p, days: p.days.filter((d) => d.id !== id) }))
        .then((ok) => { if (ok) $("#planner-add")?.focus(); });
    };
  }

  function scheduleDialog() {
    const box = openDialog("planner-schedule-dialog", "Class schedule", `
      <fieldset class="planner-weekdays"><legend>Class days</legend>
        ${WEEKDAYS.map(([name, n]) => `<label><input type="checkbox" name="planner-weekday" value="${n}"${plan.classDays.includes(n) ? " checked" : ""} /> ${name}</label>`).join("")}
      </fieldset>
      <label for="planner-term-start">First day of the term</label><input type="date" id="planner-term-start" value="${esc(plan.termStart)}" />
      <label for="planner-term-end">Last day of the term</label><input type="date" id="planner-term-end" value="${esc(plan.termEnd)}" />
      <p class="muted">Saving does not move any lesson.</p>
      <div class="planner-actions">
        <button type="button" class="planner-btn" id="planner-schedule-save">Save</button>
        <button type="button" class="secondary planner-btn" data-planner-close>Cancel</button>
      </div>`, "#planner-schedule");
    box.querySelector("#planner-schedule-save").onclick = (e) => {
      const classDays = [...box.querySelectorAll("[name=planner-weekday]:checked")].map((c) => Number(c.value)).sort();
      const termStart = box.querySelector("#planner-term-start").value;
      const termEnd = box.querySelector("#planner-term-end").value;
      if (termStart && termEnd && termEnd <= termStart) {
        box.querySelector(".planner-dialog-message").textContent = "The last day must be after the first day.";
        return;
      }
      saveFrom(box, e.target, (p) => ({ ...p, classDays, termStart, termEnd }));
    };
  }

  function noClassDialog() {
    const ready = plan.classDays.length > 0;
    const box = openDialog("planner-noclass-dialog", "No class", `
      ${ready ? `
      <label for="planner-noclass-date">Date</label><input type="date" id="planner-noclass-date" />
      <label for="planner-noclass-last">Last date, for a break (optional)</label><input type="date" id="planner-noclass-last" />
      <label for="planner-noclass-reason">Reason</label><input id="planner-noclass-reason" maxlength="100" />
      <div id="planner-noclass-preview" aria-live="polite"></div>` : '<p>Fill in the class schedule first.</p>'}
      ${plan.noClass.length ? `<details><summary>Saved No class dates (${plan.noClass.length})</summary>
        <p class="muted">Removing a date frees it. Lessons are not moved back.</p>
        ${plan.noClass.map((n) => `<p class="planner-off"><span>${esc(showDate(n.date))}${n.reason ? ` (${esc(n.reason)})` : ""}</span>
          <button type="button" class="secondary planner-btn" data-planner-unoff="${esc(n.date)}">Remove</button></p>`).join("")}
      </details>` : ""}
      <div class="planner-actions">
        ${ready ? '<button type="button" class="planner-btn" id="planner-noclass-confirm" disabled>Confirm</button>' : ""}
        <button type="button" class="secondary planner-btn" data-planner-close>Cancel</button>
      </div>`, "#planner-noclass");
    box.querySelectorAll("[data-planner-unoff]").forEach((b) => {
      b.onclick = () => saveFrom(box, b, (p) => ({ ...p, noClass: p.noClass.filter((n) => n.date !== b.dataset.plannerUnoff) }));
    });
    if (!ready) return;
    const from = box.querySelector("#planner-noclass-date");
    const last = box.querySelector("#planner-noclass-last");
    const confirmBtn = box.querySelector("#planner-noclass-confirm");
    const preview = box.querySelector("#planner-noclass-preview");
    let result = null;
    const draw = (all = false) => {
      result = from.value ? noClassMoves(plan, posts || [], from.value, last.value || from.value) : null;
      confirmBtn.disabled = !result || !!result.error;
      if (!result) { preview.innerHTML = ""; return; }
      if (result.error) { preview.innerHTML = `<p class="muted">${esc(result.error)}</p>`; return; }
      const list = all ? result.moves : result.moves.slice(0, 3);
      preview.innerHTML = `
        <p><strong>${result.moves.length} ${result.moves.length === 1 ? "lesson moves" : "lessons move"}.</strong></p>
        <ul>${list.map((m) => `<li>${label(m)}: ${esc(showDate(m.from))} → ${m.to ? esc(showDate(m.to)) : "no date left"}</li>`).join("")}</ul>
        ${result.moves.length > list.length ? '<button type="button" class="secondary planner-btn" id="planner-noclass-all">Show all</button>' : ""}
        ${result.over ? `<p class="planner-behind is-late">! ${result.over} ${result.over === 1 ? "lesson does" : "lessons do"} not fit before the term ends.</p>` : ""}
        ${result.duePosts.length ? `<p class="muted">Due dates stay as they are. Change these yourself if needed:</p>
          <ul>${result.duePosts.map((p) => `<li>${esc(p.title)} (due ${esc(p.dueDate)})</li>`).join("")}</ul>` : ""}`;
      const more = preview.querySelector("#planner-noclass-all");
      if (more) more.onclick = () => draw(true);
    };
    from.onchange = last.onchange = () => draw();
    confirmBtn.onclick = () => {
      const reason = box.querySelector("#planner-noclass-reason").value;
      const chosen = result;
      saveFrom(box, confirmBtn, (p) => applyNoClass(p, chosen, reason))
        .then((ok) => { if (!ok && box.isConnected) draw(); }); // the plan may have changed
    };
  }

  // ---------- add plan (typed rows) ----------
  function rowHtml(row) {
    return `<div class="planner-row">
      <label>Week<input type="number" min="1" max="60" data-field="week" value="${esc(row.week)}" /></label>
      <label>Day<input type="number" min="1" max="10" data-field="day" value="${esc(row.day)}" /></label>
      <label>Date (optional)<input type="date" data-field="date" value="${esc(row.date || "")}" /></label>
      <label class="planner-wide">Topic<input data-field="topic" maxlength="200" value="${esc(row.topic || "")}" /></label>
      <label class="planner-wide">Competency (optional)<textarea data-field="competency" maxlength="500">${esc(row.competency || "")}</textarea></label>
      <button type="button" class="secondary planner-btn" data-planner-row-remove>Remove row</button>
    </div>`;
  }

  const readRows = (box) => [...box.querySelectorAll(".planner-row")].map((row) => {
    const value = (f) => row.querySelector(`[data-field="${f}"]`).value;
    return {
      week: Number(value("week")), day: Number(value("day")), date: value("date"),
      topic: value("topic").trim(), competency: value("competency").trim(),
    };
  });

  function addRow(row, rows = $("#planner-rows")) {
    rows.insertAdjacentHTML("beforeend", rowHtml(row));
    const added = rows.lastElementChild;
    added.querySelector("[data-planner-row-remove]").onclick = () => added.remove();
    return added;
  }

  // The next lesson after one: the next day, or Day 1 of the next week.
  function after(prev) {
    if (!prev || !prev.week || !prev.day) return { week: 1, day: 1 };
    return prev.day < (plan.classDays.length || 5) ? { week: prev.week, day: prev.day + 1 } : { week: prev.week + 1, day: 1 };
  }

  function showAdd() {
    view = "add";
    message = "";
    host.innerHTML = `<div id="planner-add-view">
      <div class="planner-head"><h3>Add plan</h3>
        <button type="button" class="secondary planner-btn" id="planner-add-back">← Back</button></div>
      <div class="planner-actions" role="group" aria-label="How to add">
        <button type="button" class="planner-btn" id="planner-tab-type" aria-pressed="true">Type rows</button>
        <button type="button" class="secondary planner-btn" id="planner-tab-bow" aria-pressed="false">Upload BOW</button>
      </div>
      <p id="planner-message" class="planner-message" role="status"></p>
      <div id="planner-type">
        <div id="planner-rows"></div>
        <div class="planner-actions">
          <button type="button" class="secondary planner-btn" id="planner-row-add">Add row</button>
          <button type="button" class="planner-btn" id="planner-rows-save">Save plan</button>
        </div>
      </div>
      <div id="planner-bow" hidden><p class="muted">Loading…</p></div></div>`;
    const last = [...plan.days].sort(byWeekDay).at(-1);
    addRow(after(last));
    const tab = (bow) => {
      message = ""; // a message belongs to the tab it was shown on
      say();
      $("#planner-type").hidden = bow;
      $("#planner-bow").hidden = !bow;
      for (const [id, on] of [["#planner-tab-type", !bow], ["#planner-tab-bow", bow]]) {
        $(id).setAttribute("aria-pressed", String(on));
        $(id).classList.toggle("secondary", !on);
      }
    };
    $("#planner-tab-type").onclick = () => tab(false);
    $("#planner-tab-bow").onclick = () => tab(true);
    $("#planner-add-back").onclick = () => {
      const typed = readRows($("#planner-rows")).some((r) => r.topic || r.competency);
      if ((typed || watching?.edited) && !confirm("Leave without saving these rows?")) return;
      showCards("");
    };
    $("#planner-row-add").onclick = () => {
      addRow(after(readRows($("#planner-rows")).at(-1))).querySelector('[data-field="topic"]').focus();
    };
    $("#planner-rows-save").onclick = (e) => saveRows($("#planner-rows"), e.target);
    $('[data-field="topic"]').focus();
    watch(tab);
  }

  // ---------- Check all ----------
  async function showCheck() {
    view = "check";
    host.innerHTML = '<p class="muted">Loading Check all…</p>';
    try {
      const { mountReview } = await import("./review-ui.js?v=1");
      if (!alive || view !== "check" || review) return;
      review = mountReview(host, {
        ownerEmail, sectionId, onScoresChanged,
        onBack: () => { showCards(""); $("#planner-check")?.focus(); },
      });
    } catch (err) {
      console.error(err);
      if (alive) showCards("Check all could not load. Refresh to try again.");
    }
  }

  function showCards(text) {
    stopWatching();
    review?.destroy();
    review = null;
    view = "cards";
    message = text;
    render();
    $("#planner-add")?.focus();
  }

  async function saveRows(box, button, jobId) {
    const rows = readRows(box);
    box.querySelectorAll("span.planner-error").forEach((n) => n.remove());
    const errors = validateRows(rows);
    const boxes = box.querySelectorAll(".planner-row");
    for (const err of errors) {
      boxes[err.index].querySelector(`[data-field="${err.field}"]`)
        .insertAdjacentHTML("afterend", `<span class="planner-error">${esc(err.message)}</span>`);
    }
    message = !rows.length ? "Add a row first."
      : errors.length ? "Fix the marked rows."
      : !posts ? "The posts are still loading. Try again in a moment."
      : mergeRows(plan, rows, posts).plan.days.length > MAX_DAYS ? `A plan holds up to ${MAX_DAYS} lessons.` : "";
    say();
    // A long list: show the first marked row, or Save looks like it did nothing.
    if (errors.length) boxes[errors[0].index].querySelector(`[data-field="${errors[0].field}"]`).focus();
    if (message) return;
    button.disabled = true;
    let kept = [];
    const ok = await savePlan((p) => {
      const merged = mergeRows(p, rows, posts);
      kept = merged.kept;
      return { ...merged.plan, days: proposeDates(merged.plan.days, merged.plan).sort(byWeekDay) };
    }, jobId);
    button.disabled = false;
    if (!ok) { say(); return; }
    showCards(kept.length ? `Saved. Left as they were (posted or taught): ${kept.map(label).join(", ")}.` : "Saved.");
  }

  // ---------- Upload BOW ----------
  function stopWatching() {
    watching?.stop();
    watching = null;
  }

  function watch(tab) {
    stopWatching();
    const w = { jobs: null, seen: 0, drawn: "", edited: false, first: true, id: newJobId() };
    const failed = (err) => {
      console.error(err);
      const box = watching === w && $("#planner-bow");
      if (box) box.innerHTML = '<p class="muted">Couldn\'t check the laptop jobs. Press Back and try again. Typed rows still work.</p>';
    };
    const stops = [
      watchJobs({ ownerEmail, sectionId }, (jobs) => {
        w.jobs = jobs.filter((j) => j.type === "splitBow");
        if (w.first && w.jobs.length) tab(true); // show the unfinished split
        w.first = false;
        drawBow(w);
      }, failed),
      watchStatus(ownerEmail, (seen) => { w.seen = seen; drawBow(w); }),
    ];
    const timer = setInterval(() => drawBow(w), 60000); // "offline" comes with time
    w.stop = () => { clearInterval(timer); stops.forEach((stop) => stop()); };
    watching = w;
  }

  function drawBow(w) {
    const box = $("#planner-bow");
    if (!alive || view !== "add" || !box || !w.jobs) return;
    const job = w.jobs[0];
    const offline = helperOffline(w.seen, Date.now());
    const seen = w.seen ? new Date(w.seen).toLocaleString("en-PH", { dateStyle: "medium", timeStyle: "short" }) : "";
    // Redrawn only when what it says changes, so typing is never wiped.
    const key = !job ? "new" : job.state === "ready" ? `${job.id}|ready` : `${job.id}|${jobText(job, offline, seen)}`;
    if (key === w.drawn) return;
    if (job) w.id = newJobId(); // the next upload is a new job
    w.drawn = key;
    w.edited = false;
    // The button that was pressed is gone after a redraw; keep the keyboard here.
    queueMicrotask(() => {
      if (document.activeElement !== document.body || box.hidden) return;
      box.tabIndex = -1;
      box.focus({ preventScroll: true });
    });
    if (!job) { drawUpload(w, box); return; }
    if (job.state === "ready") { drawCheck(w, box, job); return; }
    box.innerHTML = `<p id="planner-job-text">${esc(jobText(job, offline, seen))}</p>
      <p class="muted">${esc(job.params?.fileName || "")}</p>
      <div class="planner-actions">
        ${job.state === "needs" ? '<button type="button" class="planner-btn" id="planner-job-retry">Try again</button>' : ""}
        ${["waiting", "needs"].includes(job.state) ? '<button type="button" class="secondary planner-btn" id="planner-job-cancel">Cancel</button>' : ""}
      </div>`;
    const act = (id, fn, refused) => {
      const button = box.querySelector(id);
      if (button) button.onclick = async () => {
        button.disabled = true;
        message = "";
        try { await fn(job.id); } catch (err) {
          console.error(err);
          message = err?.code === "permission-denied" ? refused : "Couldn't do that. Check your connection and try again.";
          button.disabled = false;
        }
        say();
      };
    };
    act("#planner-job-retry", retryJob, "It cannot be tried again.");
    act("#planner-job-cancel", cancelJob, "It already started.");
  }

  function drawUpload(w, box) {
    box.innerHTML = `<label for="planner-bow-file">Budget of Work (.docx)</label>
      <input type="file" id="planner-bow-file" accept=".docx" />
      <p class="muted">The text of this file is sent to Claude through your laptop.</p>
      <div class="planner-actions"><button type="button" class="planner-btn" id="planner-bow-send">Send to the laptop</button></div>`;
    const send = box.querySelector("#planner-bow-send");
    send.onclick = async () => {
      const file = box.querySelector("#planner-bow-file").files[0];
      message = file ? "" : "Choose the file first.";
      say();
      if (!file) return;
      send.disabled = true;
      try {
        let read;
        try { read = await readBow(file); } catch (err) { message = err.message; }
        if (read) {
          await createJob(w.id, {
            ownerEmail, uid: auth.currentUser.uid, type: "splitBow", sectionId,
            params: { text: read.text, fileName: String(file.name).slice(0, 200) },
          });
        }
      } catch (err) {
        console.error(err);
        message = "Couldn't send the file. Check your connection and try again.";
      }
      send.disabled = false;
      say();
    };
  }

  function drawCheck(w, box, job) {
    const rows = [...(job.preview?.rows || [])].sort(byWeekDay);
    // Dates as they would be saved, when the class schedule is set.
    const merged = mergeRows(plan, rows, posts || []).plan;
    const dated = proposeDates(merged.days, merged);
    const weeks = [...new Set(rows.map((r) => r.week))];
    box.innerHTML = `<h4>Check the day split</h4>
      ${(job.preview?.warnings || []).filter((t) => !/^Week \d+:/.test(t)).map((t) => `<p class="muted">${esc(t)}</p>`).join("")}
      <div id="planner-bow-rows">${weeks.map((week) => {
        const mine = rows.filter((r) => r.week === week);
        const said = mine[0].fileDays;
        return `<h4>Week ${esc(week)}</h4>${said != null && said !== mine.length
          ? `<p class="planner-behind is-late">! File says ${esc(said)} days, plan has ${mine.length}</p>` : ""}
          ${mine.map((r) => rowHtml({
            ...r, date: dated.find((d) => d.week === r.week && d.day === r.day)?.date || "",
          })).join("")}`;
      }).join("")}</div>
      <div class="planner-actions">
        <button type="button" class="secondary planner-btn" id="planner-bow-add">Add row</button>
        <button type="button" class="planner-btn" id="planner-bow-save">Save plan</button>
        <button type="button" class="secondary planner-btn" id="planner-job-cancel">Throw away</button>
      </div>`;
    const list = box.querySelector("#planner-bow-rows");
    list.querySelectorAll(".planner-row").forEach((row, i) => {
      if (rows[i].unread) row.insertAdjacentHTML("afterbegin", '<p class="planner-error planner-wide">Could not read this from the file</p>');
      row.querySelector("[data-planner-row-remove]").onclick = () => { row.remove(); w.edited = true; };
    });
    list.oninput = () => { w.edited = true; };
    box.querySelector("#planner-bow-add").onclick = () => {
      w.edited = true;
      addRow(after(readRows(list).at(-1)), list).querySelector('[data-field="topic"]').focus();
    };
    box.querySelector("#planner-bow-save").onclick = (e) => saveRows(list, e.target, job.id);
    box.querySelector("#planner-job-cancel").onclick = async () => {
      if (!confirm("Throw away this day split?")) return;
      try {
        await cancelJob(job.id);
      } catch (err) {
        console.error(err);
        message = "Couldn't do that. Check your connection and try again.";
        say();
      }
    };
  }

  start();
  return {
    setPosts(next) {
      posts = next;
      render();
    },
    destroy() {
      alive = false;
      stopWatching();
      review?.destroy();
      closeDialog();
      host.innerHTML = "";
    },
  };
}
