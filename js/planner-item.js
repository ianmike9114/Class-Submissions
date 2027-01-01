// The "Create" dialog on a day card: ask the laptop for one module, written
// work or performance task, check it, Send it, then copy the chat message.
// The chat message is always sent by hand. Only planner-ui.js imports this.
import { auth } from "./firebase-config.js";
import { escAttr as esc } from "./shared.js?v=5";
import {
  newJobId, createJob, watchJobs, watchUnsent, watchStatus, cancelJob, retryJob,
  approveJob, reviseJob, markChatSent, helperOffline, jobText,
} from "./agent-jobs.js?v=4";

const KINDS = [["module", "Module"], ["written", "Written Work"], ["performance", "Performance Task"]];
const TASK_TYPES = [["paper", "Phone or paper only"], ["lab", "Computer lab"], ["community", "Real-life community task"], ["video", "Short video or demo"]];

const options = (list) => list.map(([value, text]) => `<option value="${value}">${text}</option>`).join("");
// The address is checked again here, whatever the job says.
export function chatAddress(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" && /(^|\.)(facebook|messenger)\.com$/.test(u.hostname) ? u.href : "";
  } catch { return ""; }
}
export function pointsProblem(kind, points) {
  if (!Number.isInteger(points) || points < 0 || points > 1000) return "Points must be a whole number from 0 to 1000.";
  if (kind === "performance" && points < 4) return "A performance task needs at least 4 points.";
  if (kind === "written" && !points) return "Written work needs points.";
  return "";
}

const showDue = (date) => (/^\d{4}-\d{2}-\d{2}$/.test(date || "")
  ? new Date(`${date}T00:00:00Z`).toLocaleDateString("en-PH", { dateStyle: "medium", timeZone: "UTC" })
  : date);

export function itemDialog({ day, ownerEmail, sectionId, openDialog }) {
  const name = `Week ${day.week} Day ${day.day}`;
  const box = openDialog("planner-item-dialog", `Create for ${name}`,
    `<p class="muted">${esc(day.topic)}</p><div id="planner-item">Loading…</div>
     <div class="planner-actions"><button type="button" class="secondary planner-btn" data-planner-close>Close</button></div>`,
    `[data-planner-create="${day.id}"]`);
  const body = box.querySelector("#planner-item");
  const note = box.querySelector(".planner-dialog-message");
  body.tabIndex = -1;
  // The message is under the buttons, so on a phone it can be out of sight.
  const say = (text) => { note.textContent = text; if (text) note.scrollIntoView({ block: "nearest" }); };
  const at = (job) => job.createdAt?.toMillis?.() ?? 0;
  const w = { open: null, unsent: null, seen: 0, drawn: "", id: newJobId(), another: false };

  const mine = (jobs) => jobs.filter((j) => j.type === "makeItem" && j.dayId === day.id);
  const failed = (err) => { console.error(err); body.textContent = "Couldn't check the laptop jobs. Close this and try again."; };
  const stops = [
    watchJobs({ ownerEmail, sectionId }, (jobs) => { w.open = mine(jobs); draw(); }, failed),
    watchUnsent({ ownerEmail, sectionId }, (jobs) => { w.unsent = mine(jobs).sort((a, b) => at(b) - at(a)); draw(); }, failed),
    watchStatus(ownerEmail, (seen) => { w.seen = seen; draw(); }),
  ];
  const timer = setInterval(draw, 60000); // "offline" comes with time
  box.addEventListener("close", () => { clearInterval(timer); stops.forEach((stop) => stop()); });

  function draw() {
    if (!w.open || !w.unsent) return;
    const job = w.open[0] || (w.another ? null : w.unsent[0]);
    const offline = helperOffline(w.seen);
    const seen = w.seen ? new Date(w.seen).toLocaleString("en-PH", { dateStyle: "medium", timeStyle: "short" }) : "";
    // Redrawn only when what it shows changes, so typing is never wiped.
    const key = !job ? "new" : `${job.id}|${job.state}|${job.previewHash || ""}|${jobText(job, offline, seen)}`;
    if (key === w.drawn) return;
    const first = !w.drawn;
    w.drawn = key;
    if (job) w.id = newJobId(); // the next job is a new one
    show(job, offline, seen);
    // A redraw removes the focused control; keep keyboard users in the dialog.
    if (first || document.activeElement === document.body || document.activeElement === box) body.focus({ preventScroll: true });
  }

  function show(job, offline, seen) {
    if (!job) return drawForm();
    if (job.state === "done") return drawDone(job);
    const sent = !!(job.sendStartedAt || job.step);
    if (job.previewHash && !sent && ["ready", "needs"].includes(job.state)) return drawPreview(job, offline, seen);
    body.innerHTML = `<p id="planner-item-text" role="status">${esc(jobText(job, offline, seen))}</p>
      <div class="planner-actions">
        ${job.state === "needs" ? '<button type="button" class="planner-btn" id="planner-item-retry">Try again</button>' : ""}
        ${["waiting", "approved", "needs"].includes(job.state) && !sent ? '<button type="button" class="secondary planner-btn" id="planner-item-cancel">Cancel</button>' : ""}
      </div>`;
    // Once anything may have gone out, "Try again" goes on from where it stopped.
    act("#planner-item-retry", () => (sent ? approveJob(job.id, job.previewHash) : retryJob(job.id)), "It cannot be tried again.");
    act("#planner-item-cancel", () => cancelJob(job.id), "It already started.");
  }

  function act(selector, run, refused) {
    const button = body.querySelector(selector);
    if (button) button.onclick = async () => {
      button.disabled = true;
      say("");
      try {
        await run();
      } catch (err) {
        console.error(err);
        say(err?.message === "preview-changed" ? "The preview changed. Check it again."
          : err?.code === "permission-denied" ? refused : "Couldn't do that. Check your connection and try again.");
        button.disabled = false;
      }
    };
  }

  function drawForm() {
    body.innerHTML = `
      <label for="planner-item-kind">What to make</label><select id="planner-item-kind">${options(KINDS)}</select>
      <div id="planner-item-task" hidden><label for="planner-item-type">Kind of task</label><select id="planner-item-type">${options(TASK_TYPES)}</select></div>
      <label for="planner-item-points">Points (0 posts a module as reading only)</label><input type="number" id="planner-item-points" min="0" max="1000" value="50" />
      <label for="planner-item-due">Due date (optional)</label><input type="date" id="planner-item-due" />
      <label for="planner-item-note">Note for this one (optional)</label><textarea id="planner-item-note" maxlength="500"></textarea>
      <p class="muted">The topic and this note are sent through your laptop to Claude, or for a module to Groq or Gemini if you set that up. Nothing is posted until you press Send.</p>
      <div class="planner-actions"><button type="button" class="planner-btn" id="planner-item-create">Create</button></div>`;
    const kind = body.querySelector("#planner-item-kind");
    kind.onchange = () => { body.querySelector("#planner-item-task").hidden = kind.value !== "performance"; };
    const button = body.querySelector("#planner-item-create");
    button.onclick = async () => {
      const typed = body.querySelector("#planner-item-points").value;
      const points = typed === "" ? NaN : Number(typed); // empty is not 0
      const problem = pointsProblem(kind.value, points);
      say(problem);
      if (problem) return;
      button.disabled = true;
      try {
        await createJob(w.id, {
          ownerEmail, uid: auth.currentUser.uid, type: "makeItem", sectionId, dayId: day.id,
          params: {
            kind: kind.value, points,
            taskType: kind.value === "performance" ? body.querySelector("#planner-item-type").value : "",
            dueDate: body.querySelector("#planner-item-due").value,
            note: body.querySelector("#planner-item-note").value.trim(),
          },
        });
        w.another = false;
      } catch (err) {
        console.error(err);
        say("Couldn't send it. Check your connection and try again.");
        button.disabled = false;
      }
    };
  }

  function drawPreview(job, offline, seen) {
    const p = job.preview || {};
    const row = (title, value) => (value ? `<dt>${title}</dt><dd>${esc(value)}</dd>` : "");
    body.innerHTML = `${job.state === "needs" ? `<p role="status">${esc(jobText(job, offline, seen))}</p>` : ""}
      ${(p.warnings || []).map((t) => `<p class="planner-behind is-late">! ${esc(t)}</p>`).join("")}
      <dl class="planner-preview">
        ${row("Title", p.title)}${row("Class", p.section)}${row("Lesson", p.lesson)}
        ${row("Points", p.points ? String(p.points) : "None (reading only)")}${row("Due", showDue(p.dueDate))}
        ${row("Instructions", p.instructions)}${row("Rubric", p.rubric)}
        <dt>Files</dt><dd>${(p.files || []).map((f) => (String(f.link).startsWith("https://drive.google.com/")
          ? `<a href="${esc(f.link)}" target="_blank" rel="noopener">${esc(f.name)}</a>` : esc(f.name))).join("<br>")}</dd>
        ${row("Group chat", p.chatName || "Not set")}${row("Chat message", p.message)}
        ${row("Answer key (only you)", p.keyFolder)}
      </dl>
      <p class="muted">Nothing is posted until you press Send. You send the chat message yourself.</p>
      <label for="planner-item-again">New version makes a fresh one. Add to your note (optional)</label><textarea id="planner-item-again" maxlength="500"></textarea>
      <div class="planner-actions">
        <button type="button" class="planner-btn" id="planner-item-send">Send</button>
        <button type="button" class="secondary planner-btn" id="planner-item-new">New version</button>
        <button type="button" class="secondary planner-btn" id="planner-item-cancel">Cancel</button>
      </div>`;
    act("#planner-item-send", () => approveJob(job.id, job.previewHash), "It was not accepted. Check the preview again.");
    act("#planner-item-new", () => reviseJob(job.id, w.id, {
      ownerEmail, uid: auth.currentUser.uid, type: "makeItem", sectionId, dayId: day.id,
      params: { ...job.params, note: [job.params?.note, body.querySelector("#planner-item-again").value.trim()].filter(Boolean).join("\n").slice(-500) },
    }), "It already started.");
    act("#planner-item-cancel", () => cancelJob(job.id), "It already started.");
  }

  function drawDone(job) {
    const p = job.preview || {};
    const chat = chatAddress(p.chatUrl);
    body.innerHTML = `<p role="status">Posted to the LMS. The chat message is not sent yet.</p>
      <label for="planner-item-message">Message for ${esc(p.chatName || "the group chat")}</label>
      <textarea id="planner-item-message" rows="8" readonly>${esc(p.message)}</textarea>
      <div class="planner-actions">
        <button type="button" class="planner-btn" id="planner-item-copy">Copy message</button>
        ${chat ? `<a class="planner-btn planner-link" id="planner-item-chat" href="${esc(chat)}" target="_blank" rel="noopener">Open chat</a>` : ""}
        <button type="button" class="secondary planner-btn" id="planner-item-sent">I sent it</button>
        <button type="button" class="secondary planner-btn" id="planner-item-another">Make another item</button>
      </div>`;
    body.querySelector("#planner-item-copy").onclick = async () => {
      try {
        await navigator.clipboard.writeText(p.message);
        say("Copied.");
      } catch {
        body.querySelector("#planner-item-message").select();
        say("Copying is blocked. The message is selected, so copy it yourself.");
      }
    };
    body.querySelector("#planner-item-another").onclick = () => { w.another = true; draw(); };
    act("#planner-item-sent", () => markChatSent(job.id), "It could not be marked.");
  }
}
