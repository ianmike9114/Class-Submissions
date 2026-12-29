// Prototype only: state lives in memory, nothing is sent anywhere.
"use strict";

const TODAY = "2026-09-30", TERM_START = "2026-08-31", TERM_END = "2026-11-05";
const SECTION = "Grade 10 CSS - Test Section", GC = "Grade 10 CSS Test Section GC (sample)";
const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const toDate = (iso) => new Date(iso + "T00:00:00");
const toIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (iso, n) => { const d = toDate(iso); d.setDate(d.getDate() + n); return toIso(d); };
const fmt = (iso) => iso ? toDate(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) : "No date";

/* ---------- sample plan ---------- */
const C_INSTALL = "Install and configure computer systems", C_NET = "Set up computer networks",
  C_SERVER = "Set up computer servers", C_REPAIR = "Maintain and repair computer systems";
const WEEKS = [
  [C_INSTALL, ["OHS rules in the computer lab", "Hand tools and anti-static care", "Parts of the system unit", "Planning a PC assembly"]],
  [C_INSTALL, ["Installing the CPU and RAM", "Mounting the motherboard", "Drives, cables and power supply", "First boot and POST checks"]],
  [C_INSTALL, ["BIOS and UEFI settings", "Making a bootable USB installer", "Installing the operating system", "Partitioning and formatting"]],
  [C_INSTALL, ["Installing device drivers", "Installing application software", "Windows updates and activation", "Testing and documenting the build"]],
  [C_NET, ["Network devices and topologies", "Cable standards T568A and T568B", "Crimping a UTP cable", "Testing cables with a LAN tester"]],
  [C_NET, ["IP addresses and subnet masks", "Setting a static IP address", "Sharing files and printers", "Configuring a wireless router"]],
  [C_NET, ["Router security settings", "Checking a network with ping", "Fixing common network faults", "Network layout of a small office"]],
  [C_SERVER, ["What a server does", "Installing a server operating system", "Creating user accounts", "Folder permissions"]],
  [C_SERVER, ["Setting up DHCP", "Setting up DNS", "Remote desktop services", "Testing the server from a client PC"]],
  [C_REPAIR, ["Preventive maintenance schedule", "Cleaning and checking hardware", "Diagnosing boot problems", "Service report writing"]],
];

/* sample lesson content per topic: three key points, then one thing a learner can do alone */
const TOPIC = {
  "OHS rules in the computer lab": ["Keep liquids away from computers.", "Unplug equipment before you open it.", "Report damaged cords to your teacher.", "check one lab workstation for hazards"],
  "Hand tools and anti-static care": ["Use the right screwdriver for each screw.", "Static electricity can damage parts.", "Hold boards by their edges.", "set up an anti-static work area with its hand tools"],
  "Parts of the system unit": ["The motherboard connects all parts.", "The CPU processes instructions.", "RAM holds data while programs run.", "identify and label the parts of a system unit"],
  "Planning a PC assembly": ["Check that the parts are compatible.", "Prepare tools before you start.", "Follow a written order of steps.", "plan the assembly of one PC"],
  "Installing the CPU and RAM": ["Match the mark on the CPU with the socket.", "Never force a CPU into place.", "RAM clips lock when the module is seated.", "install a CPU and a RAM module"],
  "Mounting the motherboard": ["Place standoffs before the board.", "Line up the ports with the back plate.", "Do not overtighten screws.", "mount a motherboard in a case"],
  "Drives, cables and power supply": ["The power supply feeds every part.", "Data and power cables are different.", "Secure each drive in its bay.", "connect one drive and the power cables"],
  "First boot and POST checks": ["POST tests the hardware at startup.", "Beep codes or messages point to faults.", "Check connections before the first boot.", "do a first boot check and record the result"],
  "BIOS and UEFI settings": ["BIOS or UEFI starts before the operating system.", "Boot order decides which drive starts first.", "Note a setting before you change it.", "check the boot order and date in BIOS or UEFI"],
  "Making a bootable USB installer": ["Making the installer erases the USB drive.", "Use an official installer file.", "Back up files first.", "make a bootable USB installer"],
  "Installing the operating system": ["Check the minimum system requirements.", "Choose the correct drive.", "Create a user account at setup.", "install an operating system"],
  "Partitioning and formatting": ["A partition is a section of a drive.", "Formatting erases the partition.", "NTFS is the usual Windows file system.", "partition and format a spare drive"],
  "Installing device drivers": ["A driver lets the system use a device.", "Get drivers from the maker.", "Device Manager shows missing drivers.", "check and install one missing driver"],
  "Installing application software": ["Use licensed or free software.", "Read each setup screen.", "Test the program after installing.", "install and test one application"],
  "Windows updates and activation": ["Updates fix security problems.", "Activation confirms a genuine license.", "Restart when an update asks.", "check the update and activation status"],
  "Testing and documenting the build": ["Test each port and device.", "Write down what you installed.", "Record faults and fixes.", "test a PC and fill in a build record"],
  "Network devices and topologies": ["A switch connects devices in one network.", "A router connects different networks.", "A star topology uses a central device.", "draw and label a small star network"],
  "Cable standards T568A and T568B": ["Both standards use eight wires.", "A straight-through cable uses one standard on both ends.", "T568A and T568B swap the green and orange pairs.", "arrange the wires in the T568B order"],
  "Crimping a UTP cable": ["Strip only the outer jacket.", "Wires must reach the end of the RJ45 plug.", "The jacket must sit inside the plug.", "crimp one straight-through UTP cable"],
  "Testing cables with a LAN tester": ["Lights should follow 1 to 8 in order.", "A missing light means an open wire.", "Lights out of order mean wrong wiring.", "test a UTP cable and record the lights"],
  "IP addresses and subnet masks": ["An IPv4 address has four numbers.", "Each number is from 0 to 255.", "The subnet mask separates network and host.", "plan IP addresses for five computers"],
  "Setting a static IP address": ["A static address does not change by itself.", "Two devices must not share one address.", "Write the old settings first.", "set a static IP address and check it"],
  "Sharing files and printers": ["Share only the folders needed.", "Set who can read or change files.", "Devices must be on the same network.", "share one folder and open it from another computer"],
  "Configuring a wireless router": ["Change the default admin password.", "The SSID is the network name.", "Use WPA2 or WPA3.", "set the network name and password of a router"],
  "Router security settings": ["Use a strong admin password.", "Keep the firmware updated.", "Turn off features you do not use.", "check the security settings of a router"],
  "Checking a network with ping": ["Ping tests if a device answers.", "127.0.0.1 tests your own computer.", "Request timed out means no reply.", "ping your own computer and the router"],
  "Fixing common network faults": ["Check cables and lights first.", "Change one thing at a time.", "Test again after each fix.", "trace and record one network fault"],
  "Network layout of a small office": ["Plan where each device will go.", "Keep cables away from walkways.", "Label cables and ports.", "draw a network layout for a small office"],
  "What a server does": ["A server provides services to clients.", "Examples are file, print and web services.", "Servers need to stay available.", "list the services a small school server could give"],
  "Installing a server operating system": ["Check the server requirements.", "Set a strong administrator password.", "Name the server clearly.", "install a server operating system on a practice machine"],
  "Creating user accounts": ["Give each user a separate account.", "Give only the access needed.", "Keep passwords private.", "create two practice user accounts"],
  "Folder permissions": ["Read lets a user open files.", "Modify lets a user change files.", "Permissions can be set per group.", "set read and modify permissions on a folder"],
  "Setting up DHCP": ["DHCP gives IP addresses automatically.", "A scope is the range of addresses.", "A lease lasts for a set time.", "set up a small DHCP scope"],
  "Setting up DNS": ["DNS turns names into IP addresses.", "A record links a name to an address.", "Test a name after adding it.", "add one DNS record and test it"],
  "Remote desktop services": ["Remote access lets you control another computer.", "Allow only approved users.", "Use strong passwords.", "connect to a practice computer by remote desktop"],
  "Testing the server from a client PC": ["The client must be on the same network.", "Sign in with a test account.", "Record what works and what fails.", "test a server service from a client PC"],
  "Preventive maintenance schedule": ["Maintenance prevents many faults.", "Set how often each task is done.", "Record the date of each check.", "make a one-month maintenance schedule"],
  "Cleaning and checking hardware": ["Power off and unplug first.", "Remove dust from fans and vents.", "Check for loose cables.", "clean and check one computer"],
  "Diagnosing boot problems": ["Note the exact error message.", "Check power and cables first.", "Change one thing at a time.", "diagnose one startup problem"],
  "Service report writing": ["Write the problem as reported.", "List what you checked and fixed.", "Add the date and a recommendation.", "write a service report for one computer"],
};
const lesson = (topic) => TOPIC[topic] || [`Read your notes on ${topic}.`, "Write the important words.", "Ask your teacher about unclear parts.", `practice ${topic}`];

const days = [];
WEEKS.forEach(([comp, topics], w) => topics.forEach((topic, i) => days.push({
  id: `w${w + 1}d${i + 1}`, week: w + 1, day: i + 1, topic, comp,
  date: addDays(TERM_START, w * 7 + i), items: [], taught: false, job: null,
})));
const day = (w, d) => days.find((x) => x.week === w && x.day === d);

let seq = 0;
const item = (kind, title, extra = {}) => ({ n: ++seq, kind, title, due: "", points: 0, chat: true, ...extra });
days.forEach((d) => {
  if (d.week <= 4 && !(d.week === 4 && d.day === 4)) {
    if (d.day % 2) d.items.push(item("Module", d.topic)); else d.taught = true;
  }
});
day(2, 4).taught = false;
day(2, 4).items.push(item("Written Work", "Quiz sheet: PC assembly", { points: 20, due: "2026-09-11" }));
day(5, 4).items.push(item("Module", day(5, 4).topic, { points: 10, due: "2026-10-02" }));

const OLD = [
  { name: "Week 1 - Introduction", items: [item("Module", "Welcome to CSS NC II")] },
  { name: "Week 5 - Module 5", items: [item("Module", "Module 5: Networking basics")] },
  { name: "Week 5", items: [item("Written Work", "Networking seatwork", { points: 15, due: "2026-10-05" })] },
  { name: "Class rules", items: [item("Module", "Computer lab rules")] },
];

const S = {
  view: "section", hasPlan: true, noClass: [], open: new Set([5]), topicsOpen: false,
  offline: false, chatFail: false, limit: false, stale: false,
  check: null, split: null, addMode: "upload", classDays: [1, 2, 3, 4], start: TERM_START,
  rows: [{ week: "", day: "", date: "", topic: "", comp: "" }], err: "", dlg: null,
};

const activeJob = (d) => d.job && !["cancelled", "done"].includes(d.job.state);
function statusOf(d) {
  if (activeJob(d) && d.job.state !== "nochat" && !d.items.length) return "draft";
  if (d.items.length) return "posted";
  if (d.taught) return "taught";
  if (d.date && d.date < TODAY) return "behind";
  return "notmade";
}
const STATUS = { notmade: "\u25CB Not made", draft: "\u270E Draft", posted: "\u2713 Posted", behind: "! Behind", taught: "\u2713 Taught", noclass: "\u2013 No class" };
const badge = (s) => `<span class="badge ${s}">${STATUS[s]}</span>`;
const behindDays = () => days.filter((d) => statusOf(d) === "behind");

/* ---------- jobs (the laptop helper, faked) ---------- */
const DUR = { make: 4, send: 2, check: 9, publish: 2, split: 4 };
const newJob = (phase, extra = {}) => ({ phase, state: "waiting", t: 0, ...extra });
const RUN = { make: "working", check: "working", split: "working", send: "sending", publish: "publishing" };
const JOB_TEXT = { waiting: "Waiting", working: "Working", ready: "Ready for review", sending: "Sending", publishing: "Publishing", done: "Done", nochat: "Done, chat not sent", needs: "Needs you", cancelled: "Cancelled" };
const lastSeen = "Laptop offline. Last seen today, 7:42 AM. This starts when it is back online.";

function step(j, finish) {
  const running = RUN[j.phase];
  if (j.state === "waiting") {
    if (S.offline) return false;
    j.state = running; j.t = 0; return true;
  }
  if (j.state !== running) return false;
  if (S.offline) { j.state = "waiting"; return true; }
  j.t++;
  if (S.limit && j.t >= 2 && ["make", "check", "split"].includes(j.phase)) { j.state = "needs"; j.reason = "Claude limit reached. Nothing was posted or published."; return true; }
  if (j.t >= DUR[j.phase]) finish(j);
  return true;
}

setInterval(() => {
  let page = false;
  days.forEach((d) => {
    if (!d.job) return;
    const changed = step(d.job, (j) => {
      if (j.phase === "make") { j.state = "ready"; return; }
      if (j.sent) return;
      j.sent = true;
      j.item = item(j.spec.kind, j.spec.title, { points: j.spec.points, due: j.spec.due, chat: !S.chatFail, message: j.spec.message });
      d.items.push(j.item);
      j.state = S.chatFail ? "nochat" : "done";
    });
    if (changed) { page = true; if (S.dlg && S.dlg.type === "job" && S.dlg.id === d.id) drawDialog(); }
  });
  if (S.check && step(S.check, finishCheck)) page = true;
  if (S.split && step(S.split, (j) => { j.state = "ready"; j.rows = proposal(); })) page = true;
  if (page) render();
}, 700);

/* ---------- check all ---------- */
const ACTS = [
  { id: "a4", title: "Activity 4: IP addressing worksheet", total: 20 },
  { id: "a5", title: "Activity 5: Network devices worksheet", total: 30 },
];
const actOf = (r) => ACTS.find((a) => a.id === r.work);
/* completion rule: 80% or more done = full points, below = share x total, rounded up */
function sampleRows() {
  const r = (work, who, done, of, note, skip = "") => {
    const total = ACTS.find((a) => a.id === work).total;
    return { work, who, done: skip ? "-" : `${done}/${of}`, score: skip ? "" : done / of >= 0.8 ? total : Math.ceil(done * total / of), note, skip, act: skip ? "skip" : "publish" };
  };
  const full = "Complete. All parts answered.";
  return [
    r("a4", "Learner A", 10, 10, full),
    r("a4", "Learner B", 5, 10, "Items 6-10 are missing, so the score is partial."),
    r("a4", "Learner C", 0, 10, "", "Photo is too blurry to read."),
    r("a4", "Learner D", 8, 10, "Almost complete. Items 4 and 9 are blank."),
    r("a4", "Learner E", 0, 10, "", "Wrong activity was sent."),
    r("a4", "Learner F", 0, 10, "", "Resubmitted after this check. Check again."),
    r("a4", "Learner G", 9, 10, "Almost complete. Item 7 is blank."),
    r("a4", "Learner H", 3, 10, "Items 4-10 are missing, so the score is partial."),
    r("a5", "Learner A", 12, 12, full),
    r("a5", "Learner B", 7, 12, "Items 8-12 are missing, so the score is partial."),
    r("a5", "Learner D", 10, 12, "Almost complete. Items 11-12 are blank."),
    r("a5", "Learner E", 0, 12, "", "Page is cut off."),
    r("a5", "Learner H", 5, 12, "Items 6-12 are missing, so the score is partial."),
  ];
}
let published = [], lastBatch = 0;
function finishCheck(j) {
  if (j.phase === "check") { j.state = "ready"; j.rows = sampleRows().filter((r) => !published.some((p) => p.who === r.who && p.work === r.work)); return; }
  if (j.done) return;
  j.done = true; j.state = "done";
  const batch = j.rows.filter((r) => r.act === "publish");
  lastBatch = batch.length; published = published.concat(batch);
}
const pendingCount = () => sampleRows().length - published.length;
const actCount = (id) => { const rs = S.check.rows.filter((r) => r.work === id), n = rs.filter((r) => r.act === "publish").length; return `${n} to publish, ${rs.length - n} skipped`; };
const toPublish = () => S.check.rows.filter((r) => r.act === "publish").length;
const badScore = (r) => r.act === "publish" && (r.score === "" || Number(r.score) < 0 || Number(r.score) > actOf(r).total);

/* ---------- views ---------- */
function viewSection() {
  const late = behindDays();
  const noFit = days.filter((d) => !d.date).length;
  const c = S.check;
  const checkLabel = c && !["done", "cancelled"].includes(c.state)
    ? `See check: ${JOB_TEXT[c.state]}` : `Check all (${pendingCount()} waiting)`;
  const planner = !S.hasPlan
    ? `<div class="card stack"><h3>No plan yet</h3><p>Add your Budget of Work to see each day here.</p><button type="button" data-act="go" data-view="add">Add plan</button></div>`
    : `<p class="behind-line ${late.length ? "late" : ""}" id="behind-line">${late.length ? `! ${late.length} day${late.length > 1 ? "s" : ""} behind` : "\u2713 You are on schedule"}</p>
      <div class="row">
        ${late.length ? `<button type="button" class="secondary" data-act="first-late" data-f="late">Show first late day</button>` : ""}
        <button type="button" class="secondary" data-act="noclass" data-f="noclass">No class</button>
        <button type="button" class="secondary" data-act="go" data-view="add">Add plan</button>
      </div>
      ${noFit ? `<p class="note bad">${noFit} lesson${noFit > 1 ? "s no longer fit" : " no longer fits"} in the term (ends ${fmt(TERM_END)}).</p>` : ""}
      <div style="margin-top:0.75rem">${weekList()}</div>`;
  return `<h2>${SECTION}</h2><p class="muted">Term 2</p>
    <div class="row" style="margin-bottom:1rem"><button type="button" ${S.hasPlan ? "" : 'class="secondary"'} data-act="check" data-f="check" ${pendingCount() || (c && c.state !== "cancelled") ? "" : "disabled"}>${checkLabel}</button></div>
    ${planner}
    ${topicsPanel()}
    <p class="muted">The other cards on this page (students, settings, records, create) stay as they are now and are left out here.</p>`;
}

function weekList() {
  const weeks = [...new Set([...days.map((d) => d.week), ...OLD.map((o) => weekOf(o.name)).filter(Boolean)])].sort((a, b) => a - b);
  return weeks.map((w) => {
    const ds = days.filter((d) => d.week === w).sort((a, b) => a.day - b.day);
    const late = ds.filter((d) => statusOf(d) === "behind").length;
    const done = ds.filter((d) => ["posted", "taught"].includes(statusOf(d))).length;
    const old = OLD.filter((o) => weekOf(o.name) === w).map((o) => `<li class="day"><span class="muted">Earlier topic</span><span class="day-topic">${esc(o.name)}</span><span class="muted">${o.items.map((i) => `${i.kind}: ${esc(i.title)}`).join(", ") || "No posts"}</span></li>`).join("");
    const off = S.noClass.filter((n) => n.week === w).map((n) => `<li class="day">${badge("noclass")} <strong>${fmt(n.date)}</strong> <span class="muted">${esc(n.reason)}</span></li>`).join("");
    return `<details class="week" data-week="${w}" ${S.open.has(w) ? "open" : ""}><summary data-f="week-${w}">Week ${w}<span class="muted">${done} of ${ds.length} done${late ? `, ! ${late} behind` : ""}</span></summary>
      <ul class="week-body">${old}${off}${ds.map(dayCard).join("")}</ul></details>`;
  }).join("");
}

function dayCard(d) {
  const s = statusOf(d), j = activeJob(d) ? d.job : null;
  const btn = (act, label, cls = "secondary") => `<button type="button" class="${cls}" data-act="${act}" data-id="${d.id}" data-f="${act}-${d.id}">${label}</button>`;
  let actions = "";
  if (j && j.state !== "nochat") actions = btn("job", j.state === "ready" ? "Review draft" : "See progress");
  else {
    actions = btn("create", d.items.length ? "Create another" : "Create");
    if (d.items.length) actions += btn("posts", "View posts");
    else actions += btn("taught", d.taught ? "Undo taught" : "Mark taught");
  }
  const jobLine = j ? `<div class="muted">${JOB_TEXT[j.state]}${j.state === "waiting" && S.offline ? ": Laptop offline" : ""}</div>` : "";
  return `<li class="day ${d.date === TODAY ? "today" : ""}" id="${d.id}">
    <div class="day-head"><strong>Week ${d.week} Day ${d.day}</strong>${badge(s)}<span class="muted">${d.date ? fmt(d.date) : "Does not fit in the term"}${d.date === TODAY ? " (today)" : ""}</span></div>
    <span class="day-topic">${esc(d.topic)}</span><span class="muted">${d.comp ? esc(d.comp) : "Competency not filled in"}</span>
    ${jobLine}<div class="row">${actions}</div></li>`;
}

const weekOf = (name) => { const m = /week\s*(\d+)/i.exec(name); return m ? Number(m[1]) : 0; };
function topicsPanel() {
  const list = [];
  const weeks = [...new Set([...OLD.map((o) => weekOf(o.name)), ...days.filter((d) => d.items.length).map((d) => d.week)])].filter(Boolean).sort((a, b) => a - b);
  weeks.forEach((w) => {
    OLD.filter((o) => weekOf(o.name) === w).forEach((o) => list.push(o.name));
    days.filter((d) => d.week === w && d.items.length).sort((a, b) => a.day - b.day).forEach((d) => list.push(`Week ${w} Day ${d.day}`));
  });
  OLD.filter((o) => !weekOf(o.name)).forEach((o) => list.push(o.name));
  list.push("General");
  return `<details class="card" id="topics" ${S.topicsOpen ? "open" : ""}><summary data-f="topics">Topics (course outline order)</summary>
    <p class="muted">Sorted by week and day for you. Names with no week number come after the weeks.</p>
    <div>${list.map((n) => `<div class="topic-row"><span class="topic-name">${esc(n)}</span></div>`).join("")}</div>
    <form data-form="topic"><label for="new-topic">New topic</label><div class="row"><input id="new-topic" data-f="new-topic" required placeholder="e.g. Week 3 review" style="flex:1 1 10rem;margin:0"><button type="submit" class="secondary">Add topic</button></div></form></details>`;
}

/* ---------- add plan ---------- */
const DAYNAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function classDate(week, n) {
  const list = [...S.classDays].sort();
  if (!list.length) return "";
  let k = (week - 1) * list.length + n - 1, d = S.start;
  for (let guard = 0; guard < 400; guard++, d = addDays(d, 1)) if (list.includes(toDate(d).getDay()) && k-- === 0) return d;
  return "";
}
function proposal() {
  const rows = [];
  WEEKS.forEach(([comp, topics], w) => topics.forEach((topic, i) => rows.push({
    week: w + 1, day: i + 1, date: classDate(w + 1, i + 1), topic, comp: w === 6 && i === 1 ? "" : comp, unread: w === 6 && i === 1, fileDays: 4,
  })));
  return rows;
}

function rowFields(r, i, list) {
  const f = (k, label, type = "text", extra = "") => `<div><label for="${list}-${k}-${i}">${label}</label><input id="${list}-${k}-${i}" data-f="${list}-${k}-${i}" data-list="${list}" data-i="${i}" data-k="${k}" type="${type}" value="${esc(r[k])}" ${extra}></div>`;
  return { f };
}

function viewAdd() {
  const back = `<button type="button" class="secondary" data-act="go" data-view="section">\u2190 Back</button>`;
  const j = S.split;
  if (j && j.state === "ready") {
    const weeks = [...new Set(j.rows.map((r) => r.week))];
    return `${back}<h2 style="margin-top:0.75rem">Check the day split</h2>
      <p>This is a proposal. Fix anything, then save. Saving does not make modules.</p>
      <p class="muted">Posted and taught days stay as they are.</p>
      ${weeks.map((w) => {
        const rs = j.rows.map((r, i) => [r, i]).filter(([r]) => r.week === w);
        const blank = rs.filter(([r]) => r.unread && !r.comp).length;
        return `<details class="week" data-split="${w}" ${(j.open ||= new Set([1, 7])).has(w) ? "open" : ""}><summary data-f="split-${w}">Week ${w}<span class="muted">File says ${rs[0][0].fileDays} days, plan has ${rs.length}${blank ? `, ! ${blank} blank` : ""}</span></summary><div class="week-body">
          ${rs.map(([r, i]) => { const { f } = rowFields(r, i, "split"); return `<div class="plan-row"><strong>Day ${r.day}</strong>
            <div class="cols">${f("date", "Date", "date")}${f("topic", "Topic")}${f("comp", "Competency", "text", r.unread && !r.comp ? 'class="field-blank" aria-invalid="true"' : "")}</div>
            ${r.unread && !r.comp ? `<p class="note bad">! Could not read this from the file. Left blank for you to type.</p>` : ""}
            <button type="button" class="danger" data-act="row-del" data-i="${i}">Remove Day ${r.day}</button></div>`; }).join("")}
          <button type="button" class="secondary" data-act="row-add" data-week="${w}" style="margin-bottom:0.75rem">Add a day to Week ${w}</button></div></details>`;
      }).join("")}
      <div class="row"><button type="button" data-act="save-split">Save plan</button><button type="button" class="secondary" data-act="split-cancel">Cancel</button></div>`;
  }
  const tab = (m, label) => `<button type="button" class="${S.addMode === m ? "" : "secondary"}" aria-pressed="${S.addMode === m}" data-act="mode" data-mode="${m}" data-f="mode-${m}">${label}${S.addMode === m ? " \u2713" : ""}</button>`;
  let body;
  if (S.addMode === "hand") {
    body = `<form data-form="hand" class="card">
      <p class="muted">This works even when your laptop is off.</p>
      ${S.rows.map((r, i) => { const { f } = rowFields(r, i, "hand"); return `<div class="plan-row"><div class="cols">${f("week", "Week", "number", 'min="1" max="14" required')}${f("day", "Day", "number", 'min="1" max="6" required')}${f("date", "Date", "date", "required")}${f("topic", "Topic", "text", "required")}${f("comp", "Competency")}</div></div>`; }).join("")}
      <div class="row"><button type="submit">Save plan</button><button type="button" class="secondary" data-act="hand-add">Add another row</button></div></form>`;
  } else if (j && j.state !== "cancelled") {
    body = `<div class="card stack" role="status"><h3>${JOB_TEXT[j.state]}</h3>
      ${j.state === "waiting" ? `<p class="note warn">${S.offline ? lastSeen : "In line."}</p>` : ""}
      ${j.state === "working" ? `<p>Splitting your weeks into days.</p>${progress(j.t, DUR.split)}` : ""}
      ${j.state === "needs" ? `<p class="note bad">${j.reason}</p>` : ""}
      <div class="row">${j.state === "needs" ? `<button type="button" data-act="split-retry">Try again</button>` : ""}<button type="button" class="secondary" data-act="split-cancel">Cancel</button></div></div>`;
  } else {
    body = `<form data-form="upload" class="card">
      <label for="bow">Budget of Work file (.docx)</label><input id="bow" type="file" accept=".docx">
      <label for="start">First class day of the term</label><input id="start" type="date" value="${S.start}" required>
      <fieldset><legend>Class days</legend><div class="row">${[1, 2, 3, 4, 5].map((n) => `<label class="check"><input type="checkbox" data-classday="${n}" ${S.classDays.includes(n) ? "checked" : ""}> ${DAYNAMES[n]}</label>`).join("")}</div></fieldset>
      ${S.err ? `<p class="note bad" role="alert">${S.err}</p>` : ""}
      <div class="row"><button type="submit">Propose day split</button><button type="submit" class="secondary" data-sample="1">Use sample BOW</button></div>
      <p class="muted">Prototype: your file is not read. Both buttons show the same sample result.</p></form>`;
  }
  return `${back}<h2 style="margin-top:0.75rem">Add plan</h2><div class="row" style="margin-bottom:1rem">${tab("upload", "Upload BOW")}${tab("hand", "Type rows")}</div>${body}`;
}
const progress = (v, max, label = "") => `<div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${max}" aria-valuenow="${v}" aria-label="${label || "Progress"}"><div class="progress-fill" style="width:${Math.round(v / max * 100)}%"></div></div>`;

/* ---------- check view ---------- */
function viewCheck() {
  const back = `<button type="button" class="secondary" data-act="go" data-view="section">\u2190 Back</button>`;
  const j = S.check;
  const head = `${back}<h2 style="margin-top:0.75rem">Check all</h2><p class="muted">${SECTION}</p>`;
  if (!j || j.state === "cancelled") return `${head}<div class="card stack"><p>${pendingCount()} submissions are waiting.</p><button type="button" data-act="check-start">Check all</button></div>`;
  if (j.state === "waiting" || j.state === "working" || j.state === "needs") {
    const n = j.state === "working" ? Math.min(Math.round(j.t * pendingCount() / DUR.check), pendingCount()) : 0;
    return `${head}<div class="card stack" role="status"><h3>${JOB_TEXT[j.state]}</h3>
      ${j.state === "waiting" ? `<p class="note warn">${S.offline ? lastSeen : "In line."}</p>` : ""}
      ${j.state === "working" ? `<p>Checked ${n} of ${pendingCount()}</p>${progress(n, pendingCount(), "Checking")}` : ""}
      ${j.state === "needs" ? `<p class="note bad">${j.reason}</p>` : ""}
      <p class="muted">Learners see nothing until you publish.</p>
      <div class="row">${j.state === "needs" ? `<button type="button" data-act="check-retry">Try again</button>` : ""}${j.phase === "publish" ? "" : `<button type="button" class="secondary" data-act="check-cancel">Cancel</button>`}</div></div>`;
  }
  if (j.state === "publishing") return `${head}<div class="card stack" role="status"><h3>Publishing</h3>${progress(j.t, DUR.publish)}</div>`;
  if (j.state === "done") return `${head}<div class="card stack"><h3>\u2713 Done</h3><p>Published ${lastBatch} scores. ${pendingCount()} stay pending for you.</p>
    <ul>${ACTS.map((a) => `<li>${esc(a.title)}: ${published.slice(published.length - lastBatch).filter((r) => r.work === a.id).length} published</li>`).join("")}</ul>
    <div class="row"><button type="button" data-act="go" data-view="learner">See as a learner</button><button type="button" class="secondary" data-act="undo">Undo this publish</button></div></div>`;
  const bad = j.rows.some(badScore);
  const row = (r, i) => `<tr>
      <td data-label="Learner"><strong>${r.who}</strong></td>
      <td data-label="Done">${r.done}</td>
      <td data-label="Score"><input type="number" min="0" max="${actOf(r).total}" value="${r.score}" data-f="score-${i}" data-list="rev" data-i="${i}" data-k="score" aria-label="Score for ${r.who}, ${actOf(r).title}" ${badScore(r) ? 'class="field-blank" aria-invalid="true"' : ""}></td>
      <td data-label="Feedback"><div>${r.skip ? `<div class="note warn">Skipped: ${r.skip}</div>` : ""}<textarea data-f="note-${i}" data-list="rev" data-i="${i}" data-k="note" aria-label="Feedback for ${r.who}, ${actOf(r).title}">${esc(r.note)}</textarea></div></td>
      <td data-label="Action">${r.skip.startsWith("Resubmitted") ? `<span>Skipped</span>` : `<select data-f="act-${i}" data-list="rev" data-i="${i}" data-k="act" aria-label="Action for ${r.who}, ${actOf(r).title}"><option value="publish" ${r.act === "publish" ? "selected" : ""}>Publish</option><option value="skip" ${r.act === "skip" ? "selected" : ""}>Skip</option></select>`}</td></tr>`;
  const groups = ACTS.filter((a) => j.rows.some((r) => r.work === a.id)).map((a) => `<section data-group="${a.id}"><h3 style="margin-top:1rem">${esc(a.title)}</h3>
    <p class="muted">${a.total} points. <span data-count="${a.id}">${actCount(a.id)}</span></p>
    <table class="plain review"><thead><tr><th>Learner</th><th>Done</th><th>Score</th><th>Feedback</th><th>Action</th></tr></thead><tbody>
    ${j.rows.map((r, i) => r.work === a.id ? row(r, i) : "").join("")}</tbody></table></section>`).join("");
  return `${head}<p><strong>Ready for review.</strong> All pending work in this section. Learners see nothing yet. This table is removed after you publish or cancel.</p>
    ${S.stale ? `<p class="note warn" role="alert">! This review is more than 24 hours old. Check again before you publish.</p>` : ""}
    ${groups}
    <p id="pub-hint" class="note bad ${bad ? "" : "hidden"}">! Give every row marked Publish a score from 0 up to that activity's points.</p>
    <div class="row">${S.stale
      ? `<button type="button" data-act="check-again">Check again</button>`
      : `<button type="button" id="publish" data-act="publish" ${bad || !toPublish() ? "disabled" : ""}>Publish ${toPublish()} scores</button>`}
      <button type="button" class="secondary" data-act="check-cancel">Cancel review</button></div>`;
}

/* ---------- learner view ---------- */
function viewLearner() {
  const entry = (i) => `<details class="learner-item"><summary data-f="li-${i.n}">${esc(i.title)} <span class="muted">${i.kind}${i.due ? `, due ${fmt(i.due)}` : ""}</span></summary><p class="muted">${i.points ? `${i.points} points. Submit your own work with a link or photo.` : "Read this lesson. Nothing to submit."}</p></details>`;
  const weeks = [...new Set([...days.filter((d) => d.items.length).map((d) => d.week), ...OLD.map((o) => weekOf(o.name)).filter(Boolean)])].sort((a, b) => a - b);
  return `<button type="button" class="secondary" data-act="go" data-view="section">\u2190 Back to teacher</button>
    <h2 style="margin-top:0.75rem">My lessons</h2><p class="muted">Signed in as Learner A, ${SECTION}</p>
    <h3>Term 2</h3>
    ${weeks.map((w) => `<details class="week" ${w === 5 ? "open" : ""}><summary data-f="lw-${w}">Week ${w}</summary><div class="week-body">
      ${OLD.filter((o) => weekOf(o.name) === w).map((o) => `<h3 style="margin-top:0.5rem">${esc(o.name)}</h3>${o.items.map(entry).join("")}`).join("")}
      ${days.filter((d) => d.week === w && d.items.length).sort((a, b) => a.day - b.day).map((d) => `<h3 style="margin-top:0.75rem">Day ${d.day}</h3>${d.items.map(entry).join("")}`).join("")}
    </div></details>`).join("")}
    ${OLD.filter((o) => !weekOf(o.name)).map((o) => `<div class="card"><h3>${esc(o.name)}</h3>${o.items.map(entry).join("")}</div>`).join("")}
    ${ACTS.map((a) => { const mine = published.find((r) => r.who === "Learner A" && r.work === a.id); return `<div class="card"><h3>${esc(a.title)}</h3><p>${mine ? `\u2713 Score: ${mine.score}/${a.total}. ${esc(mine.note)}` : "Submitted. Your score shows after your teacher publishes it."}</p></div>`; }).join("")}`;
}

/* ---------- render ---------- */
function render() {
  const act = document.activeElement, key = act && act.dataset.f;
  const pos = act && act.selectionStart;
  const typed = $("#new-topic") && $("#new-topic").value;
  document.body.classList.toggle("learner", S.view === "learner");
  $("#page-title").textContent = S.view === "learner" ? "My Class" : "Teacher Dashboard";
  $("#view").innerHTML = { section: viewSection, add: viewAdd, check: viewCheck, learner: viewLearner }[S.view]();
  if (typed && $("#new-topic")) $("#new-topic").value = typed;
  if (key && !$("#dlg").open) {
    const el = $(`#view [data-f="${key}"]`);
    if (el) { el.focus({ preventScroll: true }); if (pos != null) try { el.setSelectionRange(pos, pos); } catch (e) {} }
  }
}
function go(view) { S.view = view; S.err = ""; document.body.classList.remove("sidebar-open"); render(); scrollTo(0, 0); }
function toast(text) {
  const t = document.createElement("div");
  t.className = "toast"; t.textContent = text; $("#toasts").append(t);
  setTimeout(() => t.remove(), 3500);
}

/* ---------- dialog ---------- */
const PT_TYPES = [
  ["paper", "Phone or paper only", (a) => `On one sheet, draw or write how to ${a}. Put the steps in order and add one safety rule.`, "a clear photo of your sheet"],
  ["lab", "Computer lab task", (a) => `In the computer lab, ${a} by yourself. Take a photo or screenshot of each step.`, "your photos or screenshots"],
  ["community", "Real-life community task", (a, t) => `Find a computer or network at home or nearby where "${t}" matters. Ask the owner first and change nothing. Write a short report: what you saw, how you would ${a}, and one recommendation.`, "your report as a photo or a Google Doc link"],
  ["video", "Short video or demo", (a) => `Record a video, up to 3 minutes, showing how you ${a} and explaining each step. A live demo is also fine.`, "a video link"],
];
const RUBRIC = [["Correct steps", 0.4], ["Output works", 0.3], ["Safety and care", 0.2], ["Clear explanation", 0.1]];
function rubric(points) {
  let used = 0;
  return RUBRIC.map(([n, share], i) => { const p = i === RUBRIC.length - 1 ? points - used : Math.round(points * share); used += p; return [n, p]; });
}
const rubricTable = (points) => `<table class="plain"><tbody>${rubric(points).map(([n, p]) => `<tr><th>${n}</th><td>${p}</td></tr>`).join("")}<tr><th>Total</th><td><strong>${points}</strong></td></tr></tbody></table>`;

/* sample of the PDF learners get; the answer key is never built or shown here */
function filePage(d, s, name) {
  const [a, b, c, act] = lesson(d.topic);
  const head = `<p class="paper-head">Anonang National High School<br>Anonang, San Fabian, Pangasinan</p><p class="muted">CSS 10, Week ${d.week} Day ${d.day}. Sample page.</p><h3>${esc(d.topic)}</h3>`;
  const blank = `<p>Name: ________________<br>Section: ______________ Date: ________</p>`;
  const sheet = `<h4>Part I. Explain in your own words why each one matters.</h4><ol>${[a, b, c].map((x) => `<li>${esc(x)}<br>________________________</li>`).join("")}</ol>
    <h4>Part II. Write five steps to ${esc(act)}.</h4><ol start="4">${"<li>________________________</li>".repeat(5)}</ol>`;
  if (/_Rubric/.test(name)) return `${head}<h4>Rubric (${s.points} points)</h4>${rubricTable(s.points)}`;
  if (/_PerformanceTask/.test(name)) return `${head}${blank}<h4>Your task (do it by yourself)</h4><p>${esc(s.task)}</p><h4>Submit</h4><p>Send ${s.send} on the Class Submissions LMS. ${s.points} points, due ${fmt(s.due)}.</p>`;
  if (/_Worksheet/.test(name)) return `${head}<h4>Worksheet</h4>${blank}${sheet}`;
  if (/_WrittenWork/.test(name)) return `${head}<h4>Written Work (${s.points} points)</h4>${blank}${sheet}`;
  return `${head}<h4>What you will do</h4><p>You will learn how to ${esc(act)}.</p><h4>Key points</h4><ul>${[a, b, c].map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
    <h4>Practice</h4><p>With your teacher's permission, ${esc(act)}. Write down each step you did. Follow the computer lab rules.</p>`;
}

function openDialog(d) { S.dlg = d; drawDialog(); if (!$("#dlg").open) $("#dlg").showModal(); }
function closeDialog() { $("#dlg").close(); }
$("#dlg").addEventListener("close", () => {
  const was = S.dlg; S.dlg = null; render();
  if (was && was.from) { const el = $(`[data-f="${was.from}"]`); if (el) el.focus(); }
});

function drawDialog() {
  const q = S.dlg, box = $("#dlg");
  const d = days.find((x) => x.id === q.id);
  const top = (title) => `<div class="row spread" style="flex-wrap:nowrap"><h2 id="dlg-title">${title}</h2><button type="button" class="secondary" data-act="close" aria-label="Close">\u2715</button></div>`;
  if (q.type === "noclass") {
    const plan = q.date ? shift(q.date) : null;
    box.innerHTML = `${top("No class")}
      <label for="nc-date">Date with no class</label><input id="nc-date" type="date" value="${q.date || ""}" min="${TERM_START}" max="${TERM_END}">
      <label for="nc-reason">Reason</label><input id="nc-reason" value="${esc(q.reason)}">
      ${!plan ? `<p class="muted">Pick a date to see how lessons move. Nothing changes until you confirm.</p>` : plan.error ? `<p class="note warn">${plan.error}</p>` : `
        ${movePreview(plan)}
        ${plan.over ? `<p class="note bad">! ${plan.over} lesson${plan.over > 1 ? "s do" : " does"} not fit before the term ends on ${fmt(TERM_END)}.</p>` : ""}
        ${plan.posted.length ? `<p class="note">Already posted. These due dates stay as they are now. Change them yourself if needed:<br>${plan.posted.map((p) => `${esc(p.title)} (due ${fmt(p.due)})`).join("<br>")}</p>` : ""}`}
      <div class="row"><button type="button" data-act="nc-ok" ${plan && !plan.error ? "" : "disabled"}>Confirm no class</button><button type="button" class="secondary" data-act="close">Cancel</button></div>`;
    return;
  }
  const where = `Week ${d.week} Day ${d.day}`;
  if (q.type === "create") {
    const radio = (name, val, label, on) => `<label class="check"><input type="radio" name="${name}" value="${val}" ${on ? "checked" : ""}> ${label}</label>`;
    box.innerHTML = `${top(`Create for ${where}`)}<p class="muted">${esc(d.topic)}</p>
      <form data-form="create">
        <fieldset><legend>What to make</legend>${["Module", "Written Work", "Performance Task"].map((k, i) => radio("kind", k, k, i === 0)).join("")}</fieldset>
        <fieldset id="pt-box" class="hidden"><legend>Type of task (one learner, hands-on)</legend>${PT_TYPES.map(([v, l], i) => radio("pt", v, l, i === 0)).join("")}</fieldset>
        <label class="check" id="sub-box"><input type="checkbox" id="c-submit" checked> Learners submit this</label>
        <div id="pts-box" class="cols"><div><label for="c-points">Points</label><input id="c-points" type="number" min="1" max="100" value="20" required></div><div><label for="c-due">Due date</label><input id="c-due" type="date" value="${addDays(TODAY, 2)}" min="${TODAY}" required></div></div>
        <label for="c-note">Note for the agent (optional)</label><textarea id="c-note" rows="2"></textarea>
        <div class="row"><button type="submit">Create draft</button><button type="button" class="secondary" data-act="close">Cancel</button></div>
      </form>`;
    return;
  }
  if (q.type === "posts") {
    box.innerHTML = `${top(`Posted: ${where}`)}
      ${d.items.map((i) => `<div class="plan-row"><strong>${esc(i.title)}</strong><div class="muted">${i.kind}${i.points ? `, ${i.points} points` : ""}${i.due ? `, due ${fmt(i.due)}` : ""}</div>
        ${i.chat ? `<div>\u2713 On the LMS and in the group chat.</div>` : chatFallback(i)}</div>`).join("")}
      <button type="button" class="secondary" data-act="close">Close</button>`;
    return;
  }
  const j = d.job, s = j.spec;
  if (j.state === "ready" && q.file != null) {
    const name = s.files[q.file];
    box.innerHTML = `${top("What learners get")}<p class="muted">${esc(name)}</p><button type="button" class="secondary" data-act="file-back">\u2190 Back to preview</button>
      <article class="paper">${filePage(d, s, name)}</article>`;
    return;
  }
  let body = "";
  if (j.state === "waiting") body = `<p class="note warn">${S.offline ? lastSeen : "In line."}</p>${j.phase === "make" ? `<button type="button" class="secondary" data-act="cancel-job">Cancel</button>` : `<p>Approved. It will send once.</p>`}`;
  if (j.state === "working") body = `<p>Making the ${s.kind.toLowerCase()}. You can close this and come back.</p>${progress(j.t, DUR.make)}<div class="row" style="margin-top:0.75rem"><button type="button" class="secondary" data-act="cancel-job">Cancel</button></div>`;
  if (j.state === "needs") body = `<p class="note bad">${j.reason}</p><div class="row"><button type="button" data-act="retry-job">Try again</button><button type="button" class="secondary" data-act="cancel-job">Cancel</button></div>`;
  if (j.state === "sending") body = `<p>Posting to the LMS, then the group chat.</p>${progress(j.t, DUR.send)}<button type="button" disabled>Sending...</button>`;
  if (j.state === "ready") body = `<p>Nothing is posted or sent until you press Send.</p>
    <dl class="preview">
      <dt>Files</dt><dd class="files">${s.files.map((f, i) => `<button type="button" class="secondary" data-act="file" data-i="${i}">Open ${esc(f)}</button>`).join("")}</dd>
      <dt>Title</dt><dd>${esc(s.title)}</dd>
      <dt>Section</dt><dd>${SECTION}</dd>
      <dt>Points</dt><dd>${s.points || "Not graded"}</dd>
      <dt>Due</dt><dd>${s.due ? fmt(s.due) : "No due date"}</dd>
      <dt>Group chat</dt><dd>${GC}</dd>
    </dl>
    ${s.task ? `<h3>Task (individual)</h3><p>${esc(s.task)}</p>${rubricTable(s.points)}` : ""}
    <h3>Message to the group chat</h3><div class="message">${esc(s.message)}</div>
    <p class="note">The answer key is private. Open it from your Drive. It is not shown or sent here.</p>
    ${S.offline ? `<p class="note warn">Laptop offline. If you press Send, it waits and sends when the laptop is back.</p>` : ""}
    <div class="row"><button type="button" data-act="send">Send</button><button type="button" class="secondary" data-act="revise-open">Ask for a new version</button><button type="button" class="danger" data-act="cancel-job">Cancel</button></div>
    <form data-form="revise" class="${q.revise ? "" : "hidden"}" style="margin-top:0.75rem"><label for="r-note">What should change?</label><textarea id="r-note" rows="2" required></textarea><button type="submit" class="secondary">Make new version</button></form>`;
  if (j.state === "done") body = `<p>\u2713 Posted to the LMS and sent to the group chat.</p><div class="row"><button type="button" data-act="view-post">See it as a learner</button><button type="button" class="secondary" data-act="close">Close</button></div>`;
  if (j.state === "nochat") body = `${chatFallback(j.item)}<button type="button" class="secondary" data-act="close">Close</button>`;
  if (j.state === "cancelled") body = `<p>Stopped. Nothing was posted or sent.</p><button type="button" class="secondary" data-act="close">Close</button>`;
  box.innerHTML = `${top(`${where}: ${JOB_TEXT[j.state]}`)}${body}`;
}
function chatFallback(i) {
  return `<p class="note warn">! On the LMS, but the chat message was not sent. Paste it yourself.</p>
    <textarea readonly rows="4" aria-label="Chat message">${esc(i.message)}</textarea>
    <div class="row" style="margin-bottom:0.75rem"><button type="button" data-act="copy">Copy message</button><button type="button" class="secondary" data-act="open-chat">Open chat</button></div>
    <p class="muted" data-said role="status"></p>`;
}

/* One class day later: the lesson on the chosen date (posted or not) and every later unposted one.
   Taught days and posted lessons on other dates stay. Due dates never change. */
function shift(date) {
  const isClass = (x) => S.classDays.includes(toDate(x).getDay()) && x !== date && !S.noClass.some((n) => n.date === x);
  if (S.noClass.some((n) => n.date === date)) return { error: "That date is already marked No class." };
  if (!S.classDays.includes(toDate(date).getDay())) return { error: "This class does not meet on that day." };
  const movable = days.filter((d) => !d.taught && d.date && (d.date === date || (d.date > date && !d.items.length))).sort((a, b) => a.date.localeCompare(b.date));
  const taken = new Set(days.filter((d) => !movable.includes(d)).map((d) => d.date));
  const moves = [];
  let free = date;
  for (const d of movable) {
    let to = addDays(d.date, 1);
    if (to < free) to = free;
    while (!isClass(to) || taken.has(to)) to = addDays(to, 1);
    free = addDays(to, 1);
    moves.push({ d, to: to <= TERM_END ? to : "", would: to });
  }
  const moved = movable.filter((d) => d.date === date).flatMap((d) => d.items);
  const posted = [...new Set([...moved, ...[...days, ...OLD].flatMap((d) => d.items).filter((i) => i.due >= date)])].filter((i) => i.due);
  return { moves, over: moves.filter((m) => !m.to).length, posted };
}
function movePreview(plan) {
  const table = (ms) => `<table class="plain"><tbody>${ms.map((m) => `<tr><th>Week ${m.d.week} Day ${m.d.day}</th><td>${fmt(m.d.date)} \u2192 <strong>${m.to ? fmt(m.to) : "no room"}</strong></td></tr>`).join("")}</tbody></table>`;
  const n = plan.moves.length;
  if (!n) return "<h3>No lessons move</h3>";
  const last = plan.moves[n - 1], rest = plan.moves.slice(3);
  return `<p id="move-summary"><strong>${n} lesson${n > 1 ? "s move" : " moves"}. The last one, Week ${last.d.week} Day ${last.d.day}, ${last.to ? `is now ${fmt(last.to)}` : `would fall on ${fmt(last.would)}, after the term ends`}.</strong></p>
    ${table(plan.moves.slice(0, 3))}${rest.length ? `<details id="move-rest"><summary>Show all (${rest.length} more)</summary>${table(rest)}</details>` : ""}`;
}

/* ---------- events ---------- */
function makeSpec(d, kind, pt, points, due, note) {
  const tag = `W${String(d.week).padStart(2, "0")}D${d.day}`;
  const isPT = kind === "Performance Task", isModule = kind === "Module";
  const title = `Week ${d.week} Day ${d.day} - ${kind}: ${d.topic}`;
  const names = isPT ? ["PerformanceTask", "Rubric"] : isModule ? (points ? ["Module", "Worksheet"] : ["Module"]) : ["WrittenWork"];
  const files = names.map((n) => `${tag}_${n}.pdf`);
  const type = PT_TYPES.find((t) => t[0] === pt);
  const task = isPT ? type[2](lesson(d.topic)[3], d.topic) : "", send = isPT ? type[3] : "";
  // step 9 template of the module publisher, with "Week X Day Y" for the module number
  const what = isPT ? "Read the task and the rubric, then do the task by yourself." : isModule ? "Read the module, then answer the worksheet (Part I and Part II) on your answer sheet." : "Answer the written work (Part I and Part II) on your answer sheet.";
  const lines = [`\u{1F4DA} CSS 10 Week ${d.week} Day ${d.day} is now posted!`, `Topic: ${d.topic}`, ""];
  if (points) lines.push(what, `Points: ${points} (${isPT ? "Performance Task" : "Written Work"})`,
    `Due: ${toDate(due).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" })}`, "",
    `Submit on our Class Submissions LMS: ${isPT ? send : "a clear photo of your answer sheet or a Google Doc link"}.`);
  else lines.push("Please read this before our next class.");
  lines.push(`${kind}: [link added after posting]`);
  return { kind, pt, points, due, title, files, message: lines.join("\n"), note, task, send };
}

const ACTIONS = {
  go: (b) => go(b.dataset.view),
  menu: () => document.body.classList.toggle("sidebar-open"),
  close: closeDialog,
  "first-late": () => { const d = behindDays().sort((a, b) => a.date.localeCompare(b.date))[0]; S.open.add(d.week); render(); $(`#${d.id}`).scrollIntoView({ block: "center" }); $(`#${d.id} button`).focus({ preventScroll: true }); },
  noclass: (b) => openDialog({ type: "noclass", date: "", reason: "Class suspension", from: b.dataset.f }),
  "nc-ok": () => {
    const plan = shift(S.dlg.date);
    const week = (plan.moves[0] ? plan.moves[0].d : days.find((d) => d.date >= S.dlg.date) || days[days.length - 1]).week;
    S.noClass.push({ date: S.dlg.date, reason: S.dlg.reason, week });
    plan.moves.forEach((m) => (m.d.date = m.to));
    S.open.add(week); closeDialog(); render(); toast("Lessons moved.");
  },
  taught: (b) => { const d = days.find((x) => x.id === b.dataset.id); d.taught = !d.taught; render(); },
  create: (b) => openDialog({ type: "create", id: b.dataset.id, from: b.dataset.f }),
  posts: (b) => openDialog({ type: "posts", id: b.dataset.id, from: b.dataset.f }),
  job: (b) => openDialog({ type: "job", id: b.dataset.id, from: b.dataset.f }),
  "cancel-job": () => { days.find((x) => x.id === S.dlg.id).job.state = "cancelled"; drawDialog(); render(); },
  "retry-job": () => { days.find((x) => x.id === S.dlg.id).job.state = "waiting"; drawDialog(); render(); },
  send: () => {
    const j = days.find((x) => x.id === S.dlg.id).job;
    if (j.phase !== "make" || j.state !== "ready") return;
    j.phase = "send"; j.state = "waiting"; drawDialog(); render();
  },
  file: (b) => { S.dlg.file = Number(b.dataset.i); drawDialog(); $("#dlg").scrollTop = 0; $('[data-act="file-back"]').focus(); },
  "file-back": () => { const i = S.dlg.file; S.dlg.file = null; drawDialog(); $(`[data-act="file"][data-i="${i}"]`).focus(); },
  "revise-open": () => { S.dlg.revise = true; $('[data-form="revise"]').classList.remove("hidden"); $("#r-note").focus(); },
  "view-post": () => { closeDialog(); go("learner"); },
  copy: (b) => {
    const area = b.closest(".row").previousElementSibling, said = b.closest(".row").nextElementSibling;
    const fail = () => { area.select(); said.textContent = "Press and hold the text to copy it."; };
    if (!navigator.clipboard) return fail();
    navigator.clipboard.writeText(area.value).then(() => (said.textContent = "Message copied."), fail);
  },
  "open-chat": (b) => { b.closest(".row").nextElementSibling.textContent = "In the real LMS this opens the Messenger group chat. Nothing is opened in this prototype."; },

  mode: (b) => { S.addMode = b.dataset.mode; S.err = ""; render(); },
  "hand-add": () => {
    const last = S.rows[S.rows.length - 1];
    S.rows.push({ week: last.week, day: last.day ? Number(last.day) + 1 : "", date: "", topic: "", comp: "" });
    render(); $(`#hand-topic-${S.rows.length - 1}`).focus();
  },
  "row-del": (b) => { S.split.rows.splice(Number(b.dataset.i), 1); render(); },
  "row-add": (b) => {
    const w = Number(b.dataset.week), rs = S.split.rows.filter((r) => r.week === w);
    const at = S.split.rows.lastIndexOf(rs[rs.length - 1]) + 1;
    S.split.rows.splice(at, 0, { week: w, day: Math.max(...rs.map((r) => r.day)) + 1, date: "", topic: "", comp: "", fileDays: rs[0].fileDays });
    render();
  },
  "save-split": () => {
    savePlan(S.split.rows.filter((r) => r.topic.trim()), true); S.split = null; go("section"); toast("Plan saved. No modules were made.");
  },
  "split-cancel": () => { S.split = null; render(); },
  "split-retry": () => { S.split.state = "waiting"; render(); },

  check: () => { if (pendingCount() && (!S.check || ["done", "cancelled"].includes(S.check.state))) startCheck(); go("check"); },
  "check-start": () => { startCheck(); render(); },
  "check-again": () => { S.stale = $("#p-stale").checked = false; startCheck(); render(); },
  "check-retry": () => { S.check.state = "waiting"; render(); },
  "check-cancel": () => { S.check = null; go("section"); toast("Check cancelled. Nothing was published."); },
  publish: () => {
    if (S.check.state !== "ready" || S.stale) return;
    S.check.phase = "publish"; S.check.state = "waiting"; render();
  },
  undo: () => { published.splice(published.length - lastBatch, lastBatch); S.check = null; go("section"); toast("Publish undone. Learners no longer see those scores."); },
};
function startCheck() { S.check = newJob("check"); }

function savePlan(rows, replace) {
  const keep = (d) => d.items.length || d.taught || activeJob(d);
  if (replace) for (let i = days.length - 1; i >= 0; i--) if (!keep(days[i]) && !rows.some((r) => r.week === days[i].week && r.day === days[i].day)) days.splice(i, 1);
  rows.forEach((r) => {
    const w = Number(r.week), n = Number(r.day);
    let d = day(w, n);
    if (d && keep(d)) return;
    if (!d) { d = { id: `w${w}d${n}`, week: w, day: n, items: [], taught: false, job: null }; days.push(d); }
    Object.assign(d, { date: r.date, topic: r.topic.trim(), comp: r.comp.trim() });
    S.open.add(w);
  });
  S.hasPlan = true; $("#p-noplan").checked = false;
}

document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (b && !b.disabled) ACTIONS[b.dataset.act](b);
});
// Remember which sections are open so a redraw does not close them.
document.addEventListener("toggle", (e) => {
  const el = e.target;
  const set = el.dataset.week ? S.open : el.dataset.split && S.split ? S.split.open : null;
  if (set) el.open ? set.add(Number(el.dataset.week || el.dataset.split)) : set.delete(Number(el.dataset.week || el.dataset.split));
  if (el.id === "topics") S.topicsOpen = el.open;
}, true);

document.addEventListener("input", (e) => {
  const el = e.target, list = el.dataset.list;
  if (list) {
    const rows = list === "hand" ? S.rows : list === "split" ? S.split.rows : S.check.rows;
    rows[el.dataset.i][el.dataset.k] = el.value;
    if (list === "split" && el.dataset.k === "comp") el.classList.toggle("field-blank", rows[el.dataset.i].unread && !el.value);
    if (list === "rev" && !S.stale) {
      const bad = S.check.rows.some(badScore), pub = $("#publish");
      pub.disabled = bad || !toPublish(); pub.textContent = `Publish ${toPublish()} scores`;
      ACTS.forEach((a) => { const c = $(`[data-count="${a.id}"]`); if (c) c.textContent = actCount(a.id); });
      $("#pub-hint").classList.toggle("hidden", !bad);
      if (el.dataset.k !== "note") el.closest("tr").querySelector("input").classList.toggle("field-blank", badScore(rows[el.dataset.i]));
    }
  }
  if (el.id === "nc-reason") S.dlg.reason = el.value;
});
document.addEventListener("change", (e) => {
  const el = e.target;
  const flag = { "p-offline": "offline", "p-chat": "chatFail", "p-limit": "limit", "p-stale": "stale" }[el.id];
  if (flag) { S[flag] = el.checked; render(); }
  if (el.id === "p-noplan") { S.hasPlan = !el.checked; go("section"); }
  if (el.dataset.classday) { const n = Number(el.dataset.classday); S.classDays = el.checked ? [...S.classDays, n] : S.classDays.filter((x) => x !== n); }
  if (el.id === "start") S.start = el.value;
  if (el.id === "nc-date") { S.dlg.date = el.value; drawDialog(); $("#nc-date").focus(); }
  if (el.name === "kind" || el.id === "c-submit") {
    const kind = $('[name="kind"]:checked').value;
    $("#pt-box").classList.toggle("hidden", kind !== "Performance Task");
    $("#sub-box").classList.toggle("hidden", kind !== "Module");
    const graded = kind !== "Module" || $("#c-submit").checked;
    $("#pts-box").classList.toggle("hidden", !graded);
  }
});

document.addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.target.dataset.form;
  if (form === "topic") {
    const name = $("#new-topic").value.trim();
    if (!name) return;
    $("#new-topic").value = "";
    OLD.push({ name, items: [] }); render(); toast("Topic added in week order.");
  }
  if (form === "upload") {
    if (!S.classDays.length) S.err = "Tick at least one class day.";
    else if (!e.submitter.dataset.sample && !$("#bow").files.length) S.err = "Choose a .docx file first, or use the sample.";
    else { S.err = ""; S.split = newJob("split"); }
    render();
  }
  if (form === "hand") { savePlan(S.rows, false); S.rows = [{ week: "", day: "", date: "", topic: "", comp: "" }]; go("section"); toast("Plan saved. No modules were made."); }
  if (form === "create") {
    const d = days.find((x) => x.id === S.dlg.id);
    if (activeJob(d) && d.job.state !== "nochat") return;
    const kind = $('[name="kind"]:checked').value, graded = kind !== "Module" || $("#c-submit").checked;
    const points = graded ? Number($("#c-points").value) : 0, due = graded ? $("#c-due").value : "";
    d.job = newJob("make", { spec: makeSpec(d, kind, $('[name="pt"]:checked').value, points, due, $("#c-note").value) });
    S.dlg = { type: "job", id: d.id, from: S.dlg.from }; drawDialog(); render();
  }
  if (form === "revise") {
    const j = days.find((x) => x.id === S.dlg.id).job, note = $("#r-note").value.trim();
    if (!note) return;
    j.spec.files = j.spec.files.map((f) => f.replace(/(_v(\d+))?\.pdf$/, (m, a, n) => `_v${Number(n || 1) + 1}.pdf`));
    j.phase = "make"; j.state = "waiting"; S.dlg.revise = false; drawDialog(); render();
  }
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") document.body.classList.remove("sidebar-open"); });

/* one draft already waiting for review, so the Draft state is visible at start */
day(6, 1).job = newJob("make", { state: "ready", spec: makeSpec(day(6, 1), "Module", "paper", 20, "2026-10-07", "") });
render();
