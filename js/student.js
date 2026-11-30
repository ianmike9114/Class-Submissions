import { db, ADMIN_EMAIL, isSuperAdmin } from "./firebase-config.js";
import { normTerm, normYear, displayStudentName, esc, isPastDue, isNewerVersion, safeToReload, inviteDocId } from "./shared.js?v=2";
import { guardPage, signOutUser } from "./auth.js?v=10";
import { isLmsApp, isAndroid, wantsApk, setScreenshotBlock, APP_APK_URL, APK_INSTALL_STEPS_HTML } from "./app-bridge.js?v=4";
import { startApkDownload } from "./pwa-install.js?v=3";
import {
  collection, addDoc, setDoc, doc, deleteDoc, getDoc, getDocs, updateDoc, query, where, arrayUnion, arrayRemove, serverTimestamp, documentId, onSnapshot,
  disableNetwork, enableNetwork,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { toEmbedUrl, toDownloadUrl, openInChromeButton, wireOpenInChromeButtons, extractFirstEmbeddableUrl, embedBlockFor, usesIosFileCard } from "./embed.js?v=8";
import { runCode } from "./runner.js?v=1";
import { codeBlockHtml, highlightWithin } from "./highlight.js?v=1";
import { CODE_LANGS, langOf } from "./code-langs.js?v=1";
import { mountPreview } from "./webpreview.js?v=1";
import { seededShuffle, quizDeadlineMs, servedQuestions, QUIZ_BREACH_LIMIT, isSplitWindow, hasSecondScreen } from "./quiz.js?v=8";
import { RETURN_PENALTY, maxAfterReturns, penaltyNote } from "./grading.js?v=2";
import { toast, friendlyError } from "./ui-feedback.js?v=2";
import {
  readCache, writeCache, staleSectionIds, assignmentDelta, asDoc, chunk, readStore, writeStore, fitToBudget,
  SUB_PREFIX, SUB_CACHE_TTL_MS, TERM_PREFIX, TERM_CACHE_TTL_MS, OFFLINE_PREFIX,
} from "./assignment-cache.js?v=5";
import {
  outboxPut, outboxDelete, outboxGet, outboxList, outboxMap, requestPersistentStorage,
  classifySendError, backoffMs, withSendTimeout,
} from "./outbox.js?v=2";

let currentUser = null;
function el(id) { return document.getElementById(id); }

// Admin-only, READ-ONLY "view as student". When the super admin opens
// student.html?asStudentUID=...&asStudentEmail=...&asStudentName=..., this page
// renders THAT student's dashboard (their enrollments + submissions) so the
// admin can see exactly what a student sees. Activated below only when the
// signed-in email is ADMIN_EMAIL; ignored for anyone else. Firestore lets the
// super admin read any student's docs (isSuperAdmin), and every mutation
// handler early-returns via readOnlyBlocked() so the admin cannot alter the
// student's data while previewing. Data reads use dataUID() instead of the
// signed-in uid so they hit the target student's rows.
let viewCtx = null; // { uid, email, name, readOnly } when active
function dataUID() { return viewCtx ? viewCtx.uid : currentUser.uid; }
function readOnlyBlocked() {
  if (viewCtx && viewCtx.readOnly) {
    alert("Read-only preview — you're viewing this student's page as admin. Actions are disabled.");
    return true;
  }
  return false;
}
function showViewAsBanner() {
  const b = document.createElement("div");
  b.className = "view-as-bar";
  const who = esc(viewCtx.name || viewCtx.email || viewCtx.uid);
  b.innerHTML = `&#128065; <strong>Viewing as ${who}</strong>` +
    `${viewCtx.email ? ` (${esc(viewCtx.email)})` : ""} — read-only preview. Submitting, joining, and editing are disabled.` +
    ` <button type="button" class="view-as-back">&larr; Back to teacher dashboard</button>`;
  // "View as" now opens in the same window (so it stays inside the installed
  // PWA), so the preview needs its own way back. history.back() returns to the
  // exact teacher screen when it came from there; otherwise go to the dashboard.
  b.querySelector(".view-as-back").addEventListener("click", () => {
    const fromTeacher = document.referrer && new URL(document.referrer).pathname.endsWith("/teacher.html");
    if (fromTeacher && history.length > 1) history.back();
    else location.href = "teacher.html";
  });
  // Sticky at the very top of the page so "who am I viewing" is always on
  // screen, not scrolled away with the first card.
  document.body.insertBefore(b, document.body.firstChild);
}

// Names arrive with inconsistent casing depending on source (roster
// upload already uppercases on save, but the Google-account-name
// fallback doesn't) - normalize how they *display*, without touching
// the stored value.

// Stash immediately at module load: guardPage() below may redirect a signed-
// out student to index.html for Google Sign-In before this page gets a
// second chance to read the query string - sessionStorage survives that
// same-tab navigation, a plain URL param wouldn't.
const _urlJoinCode = new URLSearchParams(location.search).get("code");
if (_urlJoinCode) sessionStorage.setItem("pendingJoinCode", _urlJoinCode.trim().toUpperCase());

// Runs once guardPage() resolves with a signed-in user - either already
// signed in when they scanned, or just back from index.html's sign-in.
// One-tap join: fills #join-code and submits the existing join-form
// handler, which already handles "already enrolled"/the name-picker.
function applyPendingJoinCode() {
  const code = sessionStorage.getItem("pendingJoinCode");
  if (!code) return;
  sessionStorage.removeItem("pendingJoinCode");
  history.replaceState(null, "", location.pathname);
  // The join card is hidden for normal use (manual codes confused students),
  // but a QR/deep-link join needs it visible so the name picker and the
  // "Request sent / waiting for approval" status message have somewhere to show.
  el("join-card").classList.remove("hidden");
  el("join-code").value = code;
  el("join-form").requestSubmit();
}

// ---------- join a class ----------
// If the section already has a roster (Set Roster, teacher side), the
// student picks their real name from it instead of trusting whatever
// Google display name shows - keeps studentName exactly matching the
// roster spelling everywhere it's later compared (Records grid, Enrolled
// Students list). No roster yet -> falls back to the old Google-name flow.
let pendingJoin = null; // { sectionDoc, section, subject } while a name picker is open

// Firestore calls that stall on a bad connection never resolve or reject on
// their own, so `await` just hangs forever with no error - the button sits
// on "Joining..." with zero feedback. Races against a timeout so a stalled
// request surfaces a message instead.
function withTimeout(promise, ms = 12000) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Taking too long - check your connection and try again.")), ms)),
  ]);
}

// status: "pending" (self-join by code/QR - the teacher must approve and
// confirm the name before the student sees the class) or "approved"
// (teacher-initiated invite, where the teacher already provided the name).
// Existing enrollments with no status field are treated as approved
// everywhere, so nothing already live is re-gated.
async function enroll(sectionId, section, subject, studentName, status = "pending") {
  if (readOnlyBlocked()) return;
  // Deterministic ID (one section + one student = one doc, always) instead
  // of addDoc's random ID - the "already enrolled?" checks above this call
  // are a query-then-write race (two tabs, a double-click before the button
  // disables), so without this a slipped-through second write could create
  // a real duplicate enrollment. With a fixed ID it can only ever overwrite
  // the same doc - and firestore.rules' student-update rule only allows
  // touching studentName/leaveRequested, so a same-student overwrite from a
  // second race loser gets cleanly rejected instead of corrupting data.
  await setDoc(doc(db, "enrollments", `${sectionId}_${currentUser.uid}`), {
    studentUID: currentUser.uid,
    studentName,
    studentEmail: currentUser.email,
    subjectId: section.subjectId,
    subjectName: subject.name,
    teacherName: subject.ownerName || "—",
    sectionId,
    sectionName: section.sectionName,
    // Sections created before multi-teacher support have no ownerEmail -
    // those belong to the super admin (the one teacher that existed then).
    ownerEmail: section.ownerEmail || ADMIN_EMAIL,
    // Join-approval workflow: pending until the teacher approves. Students
    // cannot change this field (firestore.rules limits their update to
    // studentName/leaveRequested), so they can't self-approve.
    status,
    // Powers the teacher's notification bell "new joins" bucket - flipped
    // to true once they've seen it (js/teacher.js). Missing on every
    // enrollment made before this field existed, which is fine: a query for
    // seen==false only ever matches docs that have the field, so old
    // enrollments are implicitly "already seen" with no backfill needed.
    seen: false,
    joinedAt: serverTimestamp(),
  });
}

// Auto-join for students the teacher invited by Gmail (js/teacher.js's
// "Invite by email", no email-click-to-accept step) - runs once per
// sign-in, before loadEverything() so a newly-created enrollment shows up
// on the very first render. Each invite doc is consumed (deleted) whether
// or not it resulted in a new enrollment, so a stale/duplicate invite
// can't linger and re-fire.
// Resolves true only when at least one invite created a new enrollment, so the
// boot code can run loadEverything() in parallel and reload only if needed.
async function applyPendingInvites() {
  let enrolled = false;
  const snap = await getDocs(query(collection(db, "invites"), where("studentEmail", "==", currentUser.email.toLowerCase())));
  for (const inviteDoc of snap.docs) {
    const invite = inviteDoc.data();
    const already = await getDocs(query(
      collection(db, "enrollments"),
      where("studentUID", "==", currentUser.uid),
      where("sectionId", "==", invite.sectionId)
    ));
    if (already.empty) {
      // Teacher-initiated invite already carries the teacher's chosen name,
      // so it's pre-approved - no second approval step. firestore.rules only
      // allows "approved" when the invite id is sectionId_email (checked via
      // exists()), so an old random-id invite is enrolled as "pending" instead
      // and the teacher approves it. The invite is deleted AFTER enroll() since
      // the rule needs it to still exist at write time.
      const approved = inviteDoc.id === inviteDocId(invite.sectionId, currentUser.email);
      await enroll(
        invite.sectionId,
        { subjectId: invite.subjectId, sectionName: invite.sectionName, ownerEmail: invite.ownerEmail },
        { name: invite.subjectName, ownerName: invite.teacherName },
        invite.studentName,
        approved ? "approved" : "pending"
      );
      enrolled = true;
    }
    await deleteDoc(doc(db, "invites", inviteDoc.id));
  }
  return enrolled;
}

async function renderNamePicker() {
  const { section } = pendingJoin;
  // Older sections saved a plain string[] roster before gender tracking
  // existed - normalize both shapes to plain names here.
  const rosterNames = section.roster.map((r) => (typeof r === "string" ? r : r.name));
  const container = el("join-name-picker");

  container.innerHTML = `
    <label>Which name is yours?</label>
    <select id="join-name-select">
      ${rosterNames.map((name) => `<option value="${name}">${name}</option>`).join("")}
    </select>
    <button type="button" id="join-name-confirm">This is me</button>
    <p id="join-name-message" class="muted"></p>`;

  el("join-name-confirm").addEventListener("click", async () => {
    const chosen = el("join-name-select").value;
    const btn = el("join-name-confirm");
    btn.disabled = true;
    try {
      const sectionName = pendingJoin.section.sectionName;
      await enroll(pendingJoin.sectionDoc.id, pendingJoin.section, pendingJoin.subject, chosen);
      pendingJoin = null;
      el("join-form").reset();
      container.innerHTML = "";
      el("join-message").textContent = `Request sent for ${sectionName} as ${chosen}. Waiting for your teacher to approve you.`;
      await loadEverything();
      el("waiting-approval").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      el("join-name-message").textContent = "Join failed: " + err.message;
      btn.disabled = false;
    }
  });
}

el("join-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = el("join-code").value.trim().toUpperCase();
  const msg = el("join-message");
  const btn = e.target.querySelector("button");
  msg.textContent = "";
  el("join-name-picker").innerHTML = "";

  if (!currentUser) {
    msg.textContent = "Still loading your account - wait a moment and try again.";
    return;
  }

  btn.disabled = true;
  btn.textContent = "Joining...";
  try {
    await withTimeout((async () => {
      msg.textContent = "Looking up class code...";
      // Resolve the code via the joinCodes pointer (a single get by the code
      // itself) then fetch the section by id - this avoids listing the whole
      // sections collection, which is what lets sections read be locked to
      // owners (see firestore.rules). Fallback to the old list query for any
      // section not yet migrated (pre-backfill); once sections list is locked,
      // that fallback simply returns nothing and the pointer path is the path.
      let sectionDoc = null;
      let section = null;
      const pointerSnap = await getDoc(doc(db, "joinCodes", code));
      if (pointerSnap.exists()) {
        const secId = pointerSnap.data().sectionId;
        const secSnap = await getDoc(doc(db, "sections", secId));
        if (secSnap.exists()) { sectionDoc = secSnap; section = secSnap.data(); }
      }
      if (!section) {
        try {
          const snap = await getDocs(query(collection(db, "sections"), where("joinCode", "==", code)));
          if (!snap.empty) { sectionDoc = snap.docs[0]; section = sectionDoc.data(); }
        } catch (_) { /* sections list locked - rely on the pointer path */ }
      }
      if (!section) {
        msg.textContent = "No class found with that code.";
        return;
      }

      msg.textContent = "Checking your enrollment...";
      const already = await getDocs(query(
        collection(db, "enrollments"),
        where("sectionId", "==", sectionDoc.id),
        where("studentUID", "==", currentUser.uid)
      ));
      if (!already.empty) {
        msg.textContent = "You're already enrolled in this class.";
        return;
      }

      msg.textContent = "Loading class details...";
      const subject = (await getDoc(doc(db, "subjects", section.subjectId))).data();

      if (!section.roster || section.roster.length === 0) {
        msg.textContent = "Joining...";
        await enroll(sectionDoc.id, section, subject, currentUser.displayName || currentUser.email);
        e.target.reset();
        msg.textContent = `Request sent for ${section.sectionName}. Waiting for your teacher to approve you.`;
        await loadEverything();
        el("waiting-approval").scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }

      pendingJoin = { sectionDoc, section, subject };
      msg.textContent = "";
      await renderNamePicker();
    })());
  } catch (err) {
    msg.textContent = "Join failed: " + err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = "Join";
  }
});

// ---------- load classes + assignments + submissions ----------
// Client-side "New assignment" flagging - a per-section map of the last
// time this browser saw the section's assignments. Purely localStorage: no
// Firestore write, no rules change, no quota cost (per-device is fine for a
// visual nicety). Assignments carry a numeric createdAt (Date.now()), so an
// assignment newer than the stored timestamp is "New" until the next visit.
const ASSIGN_SEEN_KEY = "assignmentsSeen";
function getAssignmentsSeen() {
  try { return JSON.parse(localStorage.getItem(ASSIGN_SEEN_KEY)) || {}; }
  catch { return {}; }
}
function saveAssignmentsSeen(map) {
  try { localStorage.setItem(ASSIGN_SEEN_KEY, JSON.stringify(map)); } catch { /* storage full/blocked - badge is optional */ }
}

// Deadline lock (client-side). dueDate is a "YYYY-MM-DD" string; submissions
// close at the end of that day, Philippine time (UTC+8). No dueDate = never
// closes (stays open forever, unchanged from before). Enforcement is only
// here + the submit-handler guard - a workflow rule, not a security boundary,
// so no firestore.rules change (see plan).

// When a regular teacher is previewing a student (viewCtx.owner set), every
// read must be owner-scoped or firestore.rules denies it - they can only see
// this student's rows inside their OWN classes. Super admin (owner null) and
// the real student (no viewCtx) read unscoped.
function ownerScope() {
  return viewCtx && viewCtx.owner ? [where("ownerEmail", "==", viewCtx.owner)] : [];
}

// Small helper: fetch docs from a collection by id, returning the snapshot docs
// that exist. Uses single-doc GETs (one per id), NOT a `where(documentId(),"in")`
// LIST query - firestore.rules only allows students a single-doc `get` on
// subjects/sections/settings (LIST is owner-only). A LIST here was silently
// denied for every real student, so getHiddenSectionIds() below threw and fell
// back to hiding nothing - which is why finished-term classes kept showing to
// students even with a current term set (it only "worked" in the super admin's
// own view, where LIST is allowed). A student is in a handful of
// sections/subjects, so per-id gets are a couple of small reads. Best-effort per
// id so one missing/denied doc never sinks the whole lookup.
async function getDocsByIds(collectionName, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  const snaps = await Promise.all(
    unique.map((id) => getDoc(doc(db, collectionName, id)).catch(() => null))
  );
  return snaps.filter((s) => s && s.exists());
}

// Term labels are free text on subjects ("2", "Term 2", "2nd") and SY may use
// a hyphen, en dash, or stray spaces - compare normalized forms so a cosmetic
// difference never makes a current class look like a past one (or vice versa).

// Returns the set of *section* ids that should be hidden from the student,
// resolved via the section doc (sectionId -> subject). A section is hidden when
// its subject is archived OR its subject's (schoolYear, term) doesn't match the
// effective current term: settings/all-teachers, else the super admin's
// settings/{ADMIN_EMAIL}, else (no admin term) the owner's settings/{ownerEmail}. Keyed off
// sectionId, not the enrollment's cached subjectId: on this live system some
// enrollments predate the subjectId field (or joined via a path that didn't
// cache it), so keying off subjectId silently missed them. The section is the
// source of truth for which subject it belongs to.
//
// Backward-compatible / non-destructive: a teacher with no current-term setting
// (or blank fields) hides nothing by term; the settings read is best-effort, so
// if the rules aren't deployed yet (or the read fails) archived hiding still
// works and no class is hidden by term. Any top-level read error returns an
// empty set, so a hiccup never blanks the dashboard - the class stays visible.
// Also returns the section docs it read (reused for topic order + the
// assignment cache's assignmentsVersion check, so sections are read once), and
// ok:false on a top-level failure so the caller doesn't cache that result.
async function getHiddenSectionIds(sectionIds) {
  try {
    // Speed: when the 30-min term cache is probably stale/absent, start the two
    // school-wide settings reads (all-teachers + the admin's) together with the
    // sections read instead of after subjects. Skipped when a fresh cache entry
    // exists (likely hit) so the Spark read budget is not spent for nothing.
    const preTc = viewCtx ? {} : readStore(TERM_PREFIX, dataUID());
    const likelyCacheHit = !viewCtx && preTc && Date.now() - preTc.at < TERM_CACHE_TTL_MS && Array.isArray(preTc.subjects);
    const pre = likelyCacheHit ? null : {
      global: getDoc(doc(db, "settings", "all-teachers")).then((g) => ({ ok: true, data: g.exists() ? g.data() : null }), (err) => ({ ok: false, err })),
      admin: getDoc(doc(db, "settings", ADMIN_EMAIL)).then((g) => ({ ok: true, doc: g }), () => ({ ok: false })),
    };
    const sectionDocs = await getDocsByIds("sections", sectionIds);
    const sectionToSubject = new Map(sectionDocs.map((d) => [d.id, d.data().subjectId]));
    // Spark read budget: subjects + term settings change rarely (a teacher
    // archives a subject, the admin switches term), so they're remembered for
    // 30 min per student (localStorage, never in "View as"). Section docs above
    // stay fresh - they carry assignmentsVersion.
    const termKey = [...new Set([...sectionToSubject.values()].filter(Boolean))].sort().join(",");
    const termCacheUid = viewCtx ? null : dataUID();
    const tc = termCacheUid ? readStore(TERM_PREFIX, termCacheUid) : {};
    if (tc.key === termKey && Date.now() - tc.at < TERM_CACHE_TTL_MS && Array.isArray(tc.subjects)) {
      if (pre) { pre.global.catch(() => {}); pre.admin.catch(() => {}); } // already settled; ignore
      return computeHiddenSections(sectionDocs, sectionToSubject, new Map(tc.subjects), new Map(tc.settings || []), tc.global || null);
    }
    const subjectDocs = await getDocsByIds("subjects", [...sectionToSubject.values()]);
    const subjectData = new Map(subjectDocs.map((d) => [d.id, d.data()]));

    // The owning teacher's current-term settings, one per distinct owner.
    // Isolated try/catch so a settings-read failure never disables archived
    // hiding (which must keep working with or without the settings rules).
    // ADMIN_EMAIL is always included: the super admin's current term is the
    // school-wide term for every owner's classes (see schoolTerm below).
    const preAdmin = pre ? await pre.admin : { ok: false };
    const ownerEmails = [...new Set([...(preAdmin.ok ? [] : [ADMIN_EMAIL]), ...[...subjectData.values()].map((s) => s.ownerEmail).filter(Boolean)])]
      .filter((e) => !(preAdmin.ok && e === ADMIN_EMAIL));
    const settingByOwner = new Map();
    try {
      if (preAdmin.ok && preAdmin.doc.exists()) settingByOwner.set(preAdmin.doc.id, preAdmin.doc.data());
      const settingDocs = await getDocsByIds("settings", ownerEmails);
      settingDocs.forEach((d) => settingByOwner.set(d.id, d.data()));
    } catch (err) {
      console.error("current-term settings read failed (no term hiding):", err);
    }

    // Site-wide "current term" a super admin can set (settings/all-teachers). When
    // present it OVERRIDES every teacher's own setting: students see ONLY that
    // SY+term across all classes, regardless of owner. Absent -> fall back to the
    // per-owner settings above. Best-effort, so a read failure just drops the
    // global override (per-owner hiding still applies).
    let globalTerm = null;
    try {
      if (pre) {
        const g = await pre.global;
        if (!g.ok) throw g.err;
        globalTerm = g.data;
      } else {
        const g = await getDoc(doc(db, "settings", "all-teachers"));
        if (g.exists()) globalTerm = g.data();
      }
    } catch (err) {
      console.error("global current-term read failed (per-owner still applies):", err);
    }
    if (termCacheUid) {
      writeStore(TERM_PREFIX, termCacheUid, { key: termKey, at: Date.now(), subjects: [...subjectData], settings: [...settingByOwner], global: globalTerm });
    }
    return computeHiddenSections(sectionDocs, sectionToSubject, subjectData, settingByOwner, globalTerm);
  } catch (err) {
    console.error("hidden-section lookup failed (showing all classes):", err);
    return { hidden: new Set(), sectionDocs: [], ok: false };
  }
}

// Pure part of getHiddenSectionIds() (fresh or term-cached inputs).
function computeHiddenSections(sectionDocs, sectionToSubject, subjectData, settingByOwner, globalTerm) {
  const globalActive = !!(globalTerm && globalTerm.currentSchoolYear && globalTerm.currentTerm);

  // Effective term, school-wide first: the site-wide override
  // (settings/all-teachers), else the SUPER ADMIN's own current term
  // (settings/{ADMIN_EMAIL}) - the admin's term wins for every teacher's
  // classes, so a teacher who left an old term saved (or never set one) can't
  // make a finished term show to students. Only when the admin has set no term
  // does an owner's own setting apply. Under any active term a subject with a
  // blank SY/term counts as a mismatch and is hidden - the teacher grid lists
  // those as "No term set" so they get fixed via Edit Year/Term.
  const adminSetting = settingByOwner.get(ADMIN_EMAIL);
  const adminActive = !!(adminSetting && adminSetting.currentSchoolYear && adminSetting.currentTerm);
  const schoolTerm = globalActive ? globalTerm : (adminActive ? adminSetting : null);

  const hiddenSubjects = new Set();
  for (const [subjectId, s] of subjectData) {
    if (s.archived === true) { hiddenSubjects.add(subjectId); continue; }
    const setting = schoolTerm || settingByOwner.get(s.ownerEmail);
    if (setting && setting.currentSchoolYear && setting.currentTerm) {
      const sameTerm = normYear(s.schoolYear) === normYear(setting.currentSchoolYear)
        && normTerm(s.term) === normTerm(setting.currentTerm);
      if (!sameTerm) hiddenSubjects.add(subjectId);
    }
  }

  const hiddenSections = new Set();
  for (const [sectionId, subjectId] of sectionToSubject) {
    if (hiddenSubjects.has(subjectId)) hiddenSections.add(sectionId);
  }
  return { hidden: hiddenSections, sectionDocs, ok: true };
}

// Spark read budget (tests/load/quota-budget.md): loadEverything() runs on
// every page load AND after every student action, so the slow-changing parts -
// the hidden-class lookup (sections/subjects/settings) - are reused in memory
// for 10 minutes while the enrolled-section set is unchanged. A join/approval
// changes the key and refetches; a page load always starts fresh. Enrollments
// are always re-read; submissions use their own per-section cache (below).
// Assignments live in the per-section cache (js/assignment-cache.js); the
// teacher "View as" preview keeps it in memory only, never in localStorage.
const PAGE_CACHE_MS = 10 * 60 * 1000;
let pageCache = null; // { key, at, info }
const memAsgCache = {};
const memSubCache = {};
// Own submission writes in this page: those sections' cached submissions are
// re-read on the next loadEverything() ("*" = all, when the section is unknown).
const dirtySubSections = new Set();
let enrollmentIdBySection = new Map();

// Call after EVERY write the student makes to their own submission (submit,
// edit, retract, quiz submit, request/cancel redo). Marks the section dirty
// here and stamps the student's own enrollment.subsVersion so their OTHER
// devices refetch too. Best-effort: until firestore.rules allows subsVersion
// the stamp is refused and other devices catch up within SUB_CACHE_TTL_MS.
async function afterOwnSubmissionWrite(assignmentId) {
  const sectionId = assignmentsById.get(assignmentId)?.sectionId;
  if (!sectionId) { dirtySubSections.add("*"); return; }
  dirtySubSections.add(sectionId);
  const enrollmentId = enrollmentIdBySection.get(sectionId);
  if (!enrollmentId || viewCtx) return;
  try {
    await updateDoc(doc(db, "enrollments", enrollmentId), { subsVersion: Date.now() });
  } catch (err) {
    console.warn("subsVersion stamp refused (other devices refresh within 1h):", err?.code || err);
  }
}

// Offline mode: set by loadEverything() when the phone has no internet but
// this student loaded the dashboard before. Everything then renders from the
// saved copies (offline snapshot + assignment/submission caches, whatever
// their age), no network read runs, and no cache is overwritten.
let offlineMode = false;
// assignmentId -> outbox item (js/outbox.js) for work saved on this phone
// but not sent yet. Refreshed on every loadEverything().
let queuedByAssignment = new Map();

// Errors that mean "no connection", not "not allowed".
function isNetworkError(err) {
  const code = err?.code;
  return navigator.onLine === false || code === "unavailable" || code === "timeout"
    || code === "deadline-exceeded" || /Taking too long|network|Failed to fetch|offline/i.test(err?.message || "");
}

function renderOfflineBar() {
  const bar = el("offline-bar");
  if (!offlineMode) { bar?.remove(); return; }
  if (bar) return;
  const div = document.createElement("div");
  div.id = "offline-bar";
  div.className = "get-app-banner";
  div.setAttribute("role", "status");
  div.innerHTML = `<span>&#128244; <strong>You're offline.</strong> Showing your saved classes. Work you submit will send by itself when you're back online.</span>`;
  document.querySelector("main")?.prepend(div);
}

async function loadEverything() {
  offlineMode = false;
  const offlineSnap = viewCtx ? null : readStore(OFFLINE_PREFIX, dataUID());
  const haveSnap = Array.isArray(offlineSnap?.enrollments);
  // A getDocs answered from Firestore's memory cache (connection dropped
  // mid-load) can be empty with no error. Treat it as "offline" so it never
  // replaces the saved copies with empty lists.
  const serverOnly = (snap) => {
    if (haveSnap && !viewCtx && snap?.metadata?.fromCache) {
      const e = new Error("Answered from cache (offline)."); e.code = "unavailable"; throw e;
    }
    return snap;
  };
  let allEnrollments = null;
  if (haveSnap && navigator.onLine === false) {
    offlineMode = true;
  } else {
    try {
      const enrollSnap = await getDocs(
        query(collection(db, "enrollments"), where("studentUID", "==", dataUID()), ...ownerScope())
      );
      // An empty answer that came from the (memory) cache means "couldn't ask
      // the server", not "no classes" - use the saved copy if there is one.
      if (haveSnap && enrollSnap.empty && enrollSnap.metadata?.fromCache) { offlineMode = true; console.info("offline mode: enrollments came from cache"); }
      else allEnrollments = enrollSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
    } catch (err) {
      if (haveSnap && isNetworkError(err)) { offlineMode = true; console.info("offline mode: enrollments read failed:", err?.code || err?.message); }
      else throw err;
    }
  }
  if (offlineMode) {
    allEnrollments = offlineSnap.enrollments;
    document.getElementById("conn-error")?.remove();
  }
  renderOfflineBar();

  // (Archived + non-current-term subjects are hidden below via getHiddenSectionIds — resolved by
  // section rather than the enrollment's cached subjectId so legacy enrollments
  // are caught too.)
  // Join-approval gate: a "pending" enrollment isn't live yet - the teacher
  // hasn't approved it. Only approved enrollments (or older ones with no
  // status field at all) unlock the class's assignments. Pending ones show in
  // a separate "waiting" block below.
  const pendingEnrollments = allEnrollments.filter((en) => en.status === "pending");
  let enrollments = allEnrollments.filter((en) => en.status !== "pending");

  // Hide classes the student shouldn't keep seeing - archived subjects (a
  // teacher archives last term's subject to clean up) AND subjects outside the
  // owning teacher's current term (see getHiddenSectionIds). Resolved by section
  // (sectionId -> subject) rather than the enrollment's cached subjectId, which
  // some legacy enrollments don't have. Filtering both arrays here hides the
  // class card, its assignments, and its outline group at once, since everything
  // downstream derives from them.
  const allSectionIds = [...new Set(allEnrollments.map((en) => en.sectionId).filter(Boolean))].sort();
  const pageKey = dataUID() + "|" + allSectionIds.join(",");
  let hiddenInfo;
  if (offlineMode) {
    hiddenInfo = { hidden: new Set(offlineSnap.hidden || []), sectionDocs: [], ok: false };
  } else if (pageCache && pageCache.key === pageKey && Date.now() - pageCache.at < PAGE_CACHE_MS) {
    hiddenInfo = pageCache.info;
  } else {
    hiddenInfo = await getHiddenSectionIds(allSectionIds);
    pageCache = hiddenInfo.ok ? { key: pageKey, at: Date.now(), info: hiddenInfo } : null;
  }
  const hiddenSectionIds = hiddenInfo.hidden;
  // Save what the dashboard needs to open offline next time (JSON, so
  // Timestamps become plain objects - nothing offline needs them). Keeps the
  // last good hidden list when this load couldn't work it out.
  if (!viewCtx && !offlineMode) {
    writeStore(OFFLINE_PREFIX, dataUID(), {
      at: Date.now(),
      enrollments: allEnrollments,
      hidden: hiddenInfo.ok ? [...hiddenSectionIds] : (offlineSnap?.hidden || []),
    });
  }
  if (hiddenSectionIds.size) {
    enrollments = enrollments.filter((en) => !hiddenSectionIds.has(en.sectionId));
    for (let i = pendingEnrollments.length - 1; i >= 0; i--) {
      if (hiddenSectionIds.has(pendingEnrollments[i].sectionId)) pendingEnrollments.splice(i, 1);
    }
  }
  // What this render is based on, for the live listener below (watchSections).
  renderedVersions = new Map(hiddenInfo.sectionDocs.map((d) => [d.id, d.data().assignmentsVersion ?? null]));
  if (!offlineMode) watchSections(enrollments.map((en) => en.sectionId));

  // Waiting-for-approval block: shown only when the student has pending joins.
  const waitingBlock = el("waiting-approval");
  if (waitingBlock) {
    if (pendingEnrollments.length) {
      waitingBlock.classList.remove("hidden");
      waitingBlock.innerHTML = `<strong>Waiting for teacher approval</strong>` +
        pendingEnrollments.map((en) => `<div class="muted" style="margin-top:0.25rem;">
          ${en.subjectName} — ${en.sectionName} (Teacher: ${en.teacherName || "—"}). You'll see the class once your teacher approves you.
        </div>`).join("");
    } else {
      waitingBlock.classList.add("hidden");
      waitingBlock.innerHTML = "";
    }
  }

  const classesList = el("classes-list");
  // Compact card grid (one column on phones): subject, section, teacher, and
  // the student's own roster name on its own line. The rarely-used actions
  // (Edit name / Request to leave) live in a "⋯" <details> menu so they don't
  // dominate every card.
  classesList.innerHTML = enrollments.length
    ? enrollments.map((en) => `
        <div class="card class-card">
          <div class="class-card-head">
            <div class="class-card-title">
              <strong>${esc(en.subjectName)}</strong>
              <div class="class-card-section">${esc(en.sectionName)}</div>
            </div>
            <details class="menu">
              <summary aria-label="Class options" title="Class options">&#8943;</summary>
              <div class="menu-panel">
                <button type="button" data-edit-my-name="${en.id}" data-raw="${esc(en.studentName)}">Edit my name</button>
                <button type="button" data-toggle-leave="${en.id}" data-current="${!!en.leaveRequested}">${en.leaveRequested ? "Cancel leave request" : "Request to leave"}</button>
              </div>
            </details>
          </div>
          <div class="muted class-card-meta">Teacher: ${esc(en.teacherName || "—")}${en.leaveRequested ? ' · <span class="status-pending">leave requested</span>' : ""}</div>
          <div class="muted class-card-meta">As: <span id="my-name-${en.id}">${esc(displayStudentName(en.studentName))}</span></div>
        </div>`).join("")
    : (pendingEnrollments.length
        ? '<p class="muted">Your join request is waiting for teacher approval.</p>'
        : '<p class="muted">Not joined to any class yet.</p>');

  classesList.querySelectorAll("[data-edit-my-name]").forEach((b) =>
    b.addEventListener("click", () => {
      const enrollmentId = b.dataset.editMyName;
      b.closest("details.menu")?.removeAttribute("open");
      const nameEl = el(`my-name-${enrollmentId}`);
      const current = b.dataset.raw;
      nameEl.innerHTML = `<input id="edit-my-name-input-${enrollmentId}" value="${esc(current)}" style="width:auto; max-width:100%; display:inline-block; margin-bottom:0;" />`;
      const input = el(`edit-my-name-input-${enrollmentId}`);
      input.focus();
      input.select();
      let saved = false;
      const save = async () => {
        if (saved) return;
        if (readOnlyBlocked()) { loadEverything(); return; }
        saved = true;
        const name = input.value.trim();
        try {
          if (name && name !== current) {
            await updateDoc(doc(db, "enrollments", enrollmentId), { studentName: name });
            toast("Saved.");
          }
        } catch (err) {
          alert("Couldn't save name: " + friendlyError(err));
        }
        loadEverything();
      };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
      input.addEventListener("blur", save);
    }));

  // Flag-only - a student can never delete their own enrollment (firestore.rules
  // keeps delete teacher-only), just request/cancel. Confirm only on the
  // outbound request (it notifies the teacher); cancelling is instant, since
  // undoing a flag shouldn't be harder than setting it.
  classesList.querySelectorAll("[data-toggle-leave]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (readOnlyBlocked()) return;
      const enrollmentId = b.dataset.toggleLeave;
      const next = b.dataset.current !== "true";
      if (next) {
        const ok = confirm("Send a request to leave this class? Your teacher will see it and can remove you.");
        if (!ok) return;
      }
      b.disabled = true;
      try {
        await updateDoc(doc(db, "enrollments", enrollmentId), { leaveRequested: next });
        toast(next ? "Leave request sent." : "Leave request cancelled.");
      } catch (err) {
        alert("Couldn't update leave request: " + friendlyError(err));
      }
      loadEverything();
    }));

  const sectionIds = enrollments.map((en) => en.sectionId);
  const list = el("assignments-list");
  // Detail-panel mode: start every render with nothing open and the
  // empty-state prompt showing. Cards are appended after this and stay
  // hidden (CSS .outline-mode) until an outline item opens one.
  list.innerHTML = '<div id="assignment-empty" class="muted">Pick an assignment from the course outline to open it.</div>';
  syncScreenshotBlock(); // nothing open now
  el("course-outline-body").innerHTML = "";
  el("course-outline").classList.add("hidden");
  el("assignment-nav")?.classList.add("hidden"); // nothing open yet on a fresh render
  // Quizzes render in their own tab (#quizzes-panel), never in the outline.
  const quizList = el("quizzes-list");
  quizList.innerHTML = '<p class="muted" id="quizzes-empty">No quizzes yet.</p>';
  updateQuizTabCount(0);
  if (sectionIds.length === 0) return;

  // Assignments: served from the per-section cache (js/assignment-cache.js
  // assignmentDelta()). A section with a complete assignmentVersions map
  // re-reads only the assignments the teacher added/edited and drops deleted
  // ones; others re-read the whole class only when its assignmentsVersion
  // changed, there's no entry, the 6h TTL passed, or the section doc couldn't
  // be read. Firestore 'in' queries cap at 30, hence the chunks. Sorted by id
  // afterwards to keep Firestore's own default (document id) order.
  const visibleSectionIds = [...new Set(sectionIds)].slice(0, 30);
  const sectionDataById = new Map(hiddenInfo.sectionDocs.map((d) => [d.id, d.data()]));
  const asgCache = viewCtx ? memAsgCache : readCache(dataUID());
  const nowMs = Date.now();
  if (!offlineMode) try {
  const plans = new Map(visibleSectionIds.map((id) => [id, sectionDataById.has(id)
    ? assignmentDelta(sectionDataById.get(id), asgCache[id], nowMs)
    : { full: true, fetchIds: [], dropIds: [] }]));
  const fullIds = new Set(visibleSectionIds.filter((id) => plans.get(id).full));
  const deltaSections = visibleSectionIds.filter((id) => !fullIds.has(id) && (plans.get(id).fetchIds.length || plans.get(id).dropIds.length));
  let deltaDocs = [];
  const deltaFetch = deltaSections.flatMap((id) => plans.get(id).fetchIds);
  if (deltaFetch.length) {
    try {
      const snaps = await Promise.all(chunk(deltaFetch).map((ids) =>
        getDocs(query(collection(db, "assignments"), where(documentId(), "in", ids))).then(serverOnly)));
      deltaDocs = snaps.flatMap((sn) => sn.docs);
    } catch (err) {
      console.warn("assignment delta fetch failed, re-reading those classes:", err);
      deltaSections.forEach((id) => fullIds.add(id));
      deltaSections.length = 0;
    }
  }
  if (fullIds.size) {
    const snaps = await Promise.all(chunk([...fullIds]).map((ids) =>
      getDocs(query(collection(db, "assignments"), where("sectionId", "in", ids))).then(serverOnly)
    ));
    for (const id of fullIds) {
      const sd = sectionDataById.get(id) || {};
      asgCache[id] = { v: sd.assignmentsVersion ?? null, at: nowMs, docs: [], av: { ...(sd.assignmentVersions || {}) } };
    }
    for (const snap of snaps) {
      for (const d of snap.docs) asgCache[d.data().sectionId]?.docs.push({ id: d.id, data: d.data() });
    }
  }
  for (const id of deltaSections) {
    const sd = sectionDataById.get(id) || {};
    const entry = asgCache[id];
    const { fetchIds, dropIds } = plans.get(id);
    const gone = new Set([...fetchIds, ...dropIds]);
    entry.docs = entry.docs.filter((d) => !gone.has(d.id));
    deltaDocs.filter((d) => d.data().sectionId === id).forEach((d) => entry.docs.push({ id: d.id, data: d.data() }));
    entry.v = sd.assignmentsVersion ?? null;
    entry.av = { ...(sd.assignmentVersions || {}) };
  }
  for (const id of Object.keys(asgCache)) if (!visibleSectionIds.includes(id)) delete asgCache[id];
  if (!viewCtx) writeCache(dataUID(), asgCache);
  } catch (err) {
    // Lost the connection part-way. The cache entries are only rebuilt after
    // all reads succeed, so the saved copies are still intact - show them.
    if (viewCtx || !haveSnap || !isNetworkError(err)) throw err;
    console.info("offline mode: assignment reads failed:", err?.code || err?.message);
    offlineMode = true;
    renderOfflineBar();
  }
  const assignSnap = {
    docs: visibleSectionIds
      .flatMap((id) => asgCache[id]?.docs || [])
      .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
      .map((d) => asDoc(d.id, d.data)),
  };

  // Group by subject so a student in multiple classes can tell which
  // assignment belongs to which - a flat list gave no such signal.
  const sectionToSubject = new Map(enrollments.map((en) => [en.sectionId, en.subjectName]));
  const subjectOrder = [...new Set(enrollments.map((en) => en.subjectName))];
  const assignmentsBySubject = new Map(subjectOrder.map((name) => [name, []]));
  for (const aDoc of assignSnap.docs) {
    const subjectName = sectionToSubject.get(aDoc.data().sectionId) || "Other";
    if (!assignmentsBySubject.has(subjectName)) assignmentsBySubject.set(subjectName, []);
    assignmentsBySubject.get(subjectName).push(aDoc);
    assignmentsById.set(aDoc.id, aDoc.data());
  }

  const allADocs = [...assignmentsBySubject.values()].flat();

  // One query for ALL of this student's own submissions, then index by
  // assignment. This replaced an N+1 that fired a separate submissions query
  // per assignment - Firestore bills per doc returned, so that multiplied a
  // student's page-load reads by their assignment count. This is a single
  // query (reads = their own submission count) and needs no composite index
  // (studentUID-only equality). Rules already allow a student to read their
  // own submissions (studentUID == request.auth.uid).
  //
  // Narrowed to the assignments actually shown (assignmentId 'in' chunks), so a
  // student's past-term submissions - which only grow - aren't re-read on every
  // load. Equality + 'in' is served by single-field index merging; if Firestore
  // ever asks for a composite index (failed-precondition) or the query fails,
  // fall back to the old unfiltered query so the dashboard never breaks.
  //
  // Cached per section (lms.subCache.<uid>, see js/assignment-cache.js) and
  // re-read only for sections whose enrollment.subsVersion changed (teacher
  // touchStudentSubs() / own writes on another device), that this page wrote
  // to (dirtySubSections), that have no entry, or past the 1h TTL.
  enrollmentIdBySection = new Map(enrollments.map((en) => [en.sectionId, en.id]));
  const subsVersionBySection = new Map(enrollments.map((en) => [en.sectionId, en.subsVersion ?? null]));
  const idsBySection = new Map();
  allADocs.forEach((d) => {
    const sec = d.data().sectionId;
    if (!idsBySection.has(sec)) idsBySection.set(sec, []);
    idsBySection.get(sec).push(d.id);
  });
  const subSections = [...idsBySection.keys()];
  const subCache = viewCtx ? memSubCache : readStore(SUB_PREFIX, dataUID());
  const subNow = Date.now();
  const staleSubs = new Set(dirtySubSections.has("*") ? subSections : [
    ...staleSectionIds(subSections.map((id) => ({ id, version: subsVersionBySection.get(id) ?? null })), subCache, subNow, SUB_CACHE_TTL_MS),
    ...subSections.filter((id) => dirtySubSections.has(id)),
  ]);
  let mySubDocs = [];
  const fromSavedSubs = () => subSections.flatMap((sec) => (subCache[sec]?.docs || []).map((d) => asDoc(d.id, d.data)));
  if (offlineMode) {
    mySubDocs = fromSavedSubs();
  } else try {
    const jobs = [...staleSubs].flatMap((sec) => chunk(idsBySection.get(sec)).map((ids) => getDocs(query(
      collection(db, "submissions"), where("studentUID", "==", dataUID()), where("assignmentId", "in", ids), ...ownerScope()
    )).then((snap) => [sec, serverOnly(snap)])));
    const results = await Promise.all(jobs);
    for (const sec of staleSubs) subCache[sec] = { v: subsVersionBySection.get(sec) ?? null, at: subNow, docs: [] };
    for (const [sec, snap] of results) snap.docs.forEach((d) => subCache[sec].docs.push({ id: d.id, data: d.data() }));
    for (const id of Object.keys(subCache)) if (!idsBySection.has(id)) delete subCache[id];
    dirtySubSections.clear();
    if (!viewCtx) writeStore(SUB_PREFIX, dataUID(), fitToBudget(subCache));
    mySubDocs = subSections.flatMap((sec) => (subCache[sec]?.docs || []).map((d) => asDoc(d.id, d.data)));
  } catch (err) {
    console.warn("filtered submissions query failed, using full query:", err);
    try {
      const all = serverOnly(await getDocs(
        query(collection(db, "submissions"), where("studentUID", "==", dataUID()), ...ownerScope())
      ));
      mySubDocs = all.docs;
    } catch (err2) {
      if (viewCtx || !haveSnap || !isNetworkError(err2)) throw err2;
      console.info("offline mode: submission reads failed:", err2?.code || err2?.message);
      offlineMode = true;
      renderOfflineBar();
      mySubDocs = fromSavedSubs();
    }
  }
  // Work saved on this phone but not sent yet (js/outbox.js): its card shows
  // "Waiting to send" / "Needs attention" instead of the server's state.
  queuedByAssignment = viewCtx ? new Map() : await outboxMap(dataUID());
  maybeShowHomeScreenTip();
  const subDocsByAssignment = new Map();
  mySubDocs.forEach((d) => {
    const assignmentId = d.data().assignmentId;
    // Keep the first seen per assignment - matches the old per-assignment
    // query's .docs[0] (a student has at most one submission per assignment).
    if (!subDocsByAssignment.has(assignmentId)) subDocsByAssignment.set(assignmentId, d);
  });

  const seen = getAssignmentsSeen();

  // Material "done" state lives on the student's own enrollment doc
  // (doneMaterials: assignmentId[]) - one enrollment per section, and a
  // material belongs to one section. Already loaded above, so no extra reads.
  const sectionToEnrollment = new Map(enrollments.map((en) => [en.sectionId, en]));
  const doneMaterialIds = new Set(enrollments.flatMap((en) => en.doneMaterials || []));

  const quizHeadings = new Set();
  let quizzesToTake = 0;
  for (const [subjectName, aDocs] of assignmentsBySubject) {
    if (aDocs.length === 0) continue;
    const heading = document.createElement("h3");
    heading.textContent = subjectName;
    heading.dataset.subjectHeading = subjectName;
    list.appendChild(heading);

    for (const aDoc of aDocs) {
      const a = aDoc.data();
      const subDoc = subDocsByAssignment.get(aDoc.id);
      // "New" only when this section has a known last-seen baseline (so a
      // student's first-ever load doesn't flag every assignment) and the
      // assignment was created after it.
      const isNew = a.createdAt && seen[a.sectionId] != null && a.createdAt > seen[a.sectionId];

      const row = document.createElement("div");
      row.className = "card";
      row.dataset.title = a.title;
      row.dataset.subject = subjectName;
      row.dataset.assignmentId = aDoc.id;
      if (a.protectFile) row.dataset.protected = "1"; // screenshot-blocked in the app (syncScreenshotBlock)

      if (a.type === "material") {
        // Read-only reference material: no due date, no points, no submit
        // form. Just the title, any instructions, the embedded material, and a
        // student-facing "mark done" toggle (personal progress, not graded).
        row.dataset.material = "1"; // screenshot-blocked in the app (syncScreenshotBlock)
        const isDone = doneMaterialIds.has(aDoc.id);
        row.innerHTML = `
          <strong>${a.title}</strong> <span class="status-ai-drafted">Material</span>
          ${isDone ? '<span class="status-published"> ✓ Done</span>' : ""}
          ${isNew ? '<span class="status-pending"> New</span>' : ""}
          ${instructionsText(a) ? `<p class="instructions-text">${esc(instructionsText(a))}</p>` : ""}
          ${materialBlock(a)}
          <div style="margin-top:0.6rem;">
            <button type="button" class="${isDone ? "secondary" : ""}" data-toggle-done="${aDoc.id}" data-section="${a.sectionId}">
              ${isDone ? "Undo" : "Mark as done"}
            </button>
          </div>`;
      } else if (queuedByAssignment.has(aDoc.id) && !isQuizAssignment(a)) {
        row.innerHTML = renderQueuedCard(a, queuedByAssignment.get(aDoc.id));
      } else if (!subDoc) {
        const instructionsFileBlock = materialBlock(a);
        const uploadFolderBlock = a.uploadFolderLink
          ? `<div class="muted"><a href="${a.uploadFolderLink}" target="_blank" rel="noopener">Upload here (large files, e.g. video)</a>${openInChromeButton(a.uploadFolderLink)}</div>`
          : "";
        row.innerHTML = `
          <strong>${a.title}</strong> <span class="muted">due ${a.dueDate || "no date"}</span>
          ${isNew ? '<span class="status-pending"> New</span>' : ""}
          ${instructionsText(a) ? `<p class="instructions-text">${esc(instructionsText(a))}</p>` : ""}
          ${instructionsFileBlock}
          ${uploadFolderBlock}
          ${a.allowedFileTypes === "quiz" ? "" : `<div class="muted">Type: ${a.allowedFileTypes}</div>`}
          <div class="muted">Total points: ${a.totalPoints}</div>
          ${isPastDue(a)
            ? `<p class="status-pending" style="display:inline-block; margin-top:0.5rem;">Closed — deadline passed (was due ${a.dueDate})</p>`
            : a.allowedFileTypes === "quiz"
            ? renderQuizIntro(aDoc.id, a)
            : renderSubmitForm(aDoc.id, a)}`;
      } else {
        const s = subDoc.data();
        const isQuiz = a.allowedFileTypes === "quiz";
        const statusLabel = isQuiz && s.status !== "published" ? "Quiz submitted — your score shows here once your teacher checks it"
          : s.status === "published" ? "Graded"
          : s.status === "returned" ? "Returned — please revise and resubmit"
          : "Submitted, pending review";
        // Graded work stays locked, but the student can ask the teacher to
        // reopen it for a redo (mirrors the leave-request flag flow): send a
        // request, or cancel one already sent. The teacher's "Allow redo"
        // flips this back to "returned" - see js/teacher.js.
        const redoBlock = s.status !== "published" ? "" : s.resubmitRequested
          ? `<div class="muted" style="margin-top:0.5rem;">Redo request sent — waiting for your teacher.
               <button type="button" class="secondary" data-cancel-redo="${subDoc.id}">Cancel request</button></div>`
          : `<div style="margin-top:0.5rem;">
               <button type="button" class="secondary" data-request-redo="${subDoc.id}">Request to redo</button>
               <span class="muted"> Ask your teacher to reopen this so you can improve it.</span></div>`;
        // Quizzes: no edit/remove/redo from the student side (answers are
        // final once submitted; a retake is the teacher's call).
        const actionsBlock = isQuiz
          ? (s.status === "published" ? renderResult(s, a) : "")
          : s.status === "published"
          ? renderResult(s, a) + redoBlock
          : isPastDue(a)
          ? `<div class="muted" style="margin-top:0.5rem;">Deadline passed — locked, no more changes.</div>`
          : `<div style="margin-top:0.5rem;">
               <button type="button" class="${s.status === "returned" ? "" : "secondary"}" data-edit-submission="${subDoc.id}">${s.status === "returned" ? "Resubmit" : "Edit submission"}</button>
               ${s.status === "returned" || s.returnCount > 0 ? "" // keeps the late-resubmission penalty (firestore.rules)
                 : `<button type="button" class="danger" data-remove-submission="${subDoc.id}">Remove submission</button>`}
             </div>
             <div data-edit-container="${subDoc.id}"></div>`;
        // A returned submission may still carry the previous grade (a redo the
        // teacher allowed keeps the old score until the new work is re-graded)
        // - show it so the student isn't left thinking the grade vanished.
        const hasOldGrade = s.finalGrade?.score !== undefined && a.totalPoints !== undefined;
        const oldGradeLine = s.status === "returned" && hasOldGrade
          ? `<p class="muted">Current grade (updates when re-graded): ${s.finalGrade.score} / ${a.totalPoints}</p>`
          : "";
        row.innerHTML = `
          <strong>${a.title}</strong>
          <span class="status-${s.status}"> — ${statusLabel}</span>
          ${s.status === "returned" && s.finalGrade?.feedback ? `<p class="muted">${s.finalGrade.feedback}</p>` : ""}
          ${oldGradeLine}
          ${s.status !== "published" && penaltyNote(a.totalPoints, s.returnCount)
            ? `<p class="status-returned" data-cap-note>Late resubmission: your max score is now ${maxAfterReturns(a.totalPoints, s.returnCount)} / ${a.totalPoints} (−${RETURN_PENALTY} each time it is returned for revision).</p>` : ""}
          ${materialBlock(a)}
          ${renderSubmittedWork(s, a)}
          ${actionsBlock}`;
      }
      if (isQuizAssignment(a)) {
        // Quiz cards are always visible in the Quizzes tab, under a subject
        // heading of their own (the outline-mode list keeps everything else).
        el("quizzes-empty")?.remove();
        if (!quizHeadings.has(subjectName)) {
          quizHeadings.add(subjectName);
          const qh = document.createElement("h3");
          qh.textContent = subjectName;
          quizList.appendChild(qh);
        }
        if (!subDoc && !isPastDue(a)) quizzesToTake++;
        quizList.appendChild(row);
      } else {
        list.appendChild(row);
      }

      // Material "mark done / undo": toggles this assignment id in the
      // student's own enrollment.doneMaterials. arrayUnion/arrayRemove keeps it
      // atomic if two tabs race. Fails closed with a friendly message if the
      // rules allowlist for doneMaterials isn't deployed yet.
      const doneBtn = row.querySelector("[data-toggle-done]");
      if (doneBtn) {
        doneBtn.addEventListener("click", async () => {
          if (readOnlyBlocked()) return;
          const en = sectionToEnrollment.get(doneBtn.dataset.section);
          if (!en) return;
          const markingDone = !doneMaterialIds.has(aDoc.id);
          doneBtn.disabled = true;
          try {
            await updateDoc(doc(db, "enrollments", en.id), {
              doneMaterials: markingDone ? arrayUnion(aDoc.id) : arrayRemove(aDoc.id),
            });
            loadEverything();
          } catch (err) {
            alert("Couldn't save that just yet — please try again in a moment.");
            doneBtn.disabled = false;
          }
        });
      }

      // Graded-work redo request / cancel (published cards only). Flag-only
      // write - firestore.rules lets a student toggle just resubmitRequested
      // on their own doc, never the score or status. The teacher's "Allow
      // redo" is what actually reopens it (sets status back to "returned").
      const requestRedoBtn = row.querySelector("[data-request-redo]");
      if (requestRedoBtn) {
        requestRedoBtn.addEventListener("click", async () => {
          if (readOnlyBlocked()) return;
          const ok = confirm("Ask your teacher to reopen this graded assignment so you can redo it? They'll see your request.");
          if (!ok) return;
          requestRedoBtn.disabled = true;
          try {
            await updateDoc(doc(db, "submissions", subDoc.id), { resubmitRequested: true });
            await afterOwnSubmissionWrite(subDoc.data().assignmentId);
            alert("Request sent — your teacher will decide whether to reopen it.");
            loadEverything();
          } catch (err) {
            alert("Couldn't send request: " + friendlyError(err));
            requestRedoBtn.disabled = false;
          }
        });
      }
      const cancelRedoBtn = row.querySelector("[data-cancel-redo]");
      if (cancelRedoBtn) {
        cancelRedoBtn.addEventListener("click", async () => {
          if (readOnlyBlocked()) return;
          cancelRedoBtn.disabled = true;
          try {
            await updateDoc(doc(db, "submissions", subDoc.id), { resubmitRequested: false });
            await afterOwnSubmissionWrite(subDoc.data().assignmentId);
            loadEverything();
          } catch (err) {
            alert("Couldn't cancel request: " + friendlyError(err));
            cancelRedoBtn.disabled = false;
          }
        });
      }

      // Only while pending/returned - once graded (published), the
      // submission is immutable from the student's side (firestore.rules
      // enforces this too, not just hidden here).
      if (subDoc && subDoc.data().status !== "published") {
        const removeBtn = row.querySelector("[data-remove-submission]");
        if (removeBtn) {
          removeBtn.addEventListener("click", async () => {
            if (readOnlyBlocked()) return;
            const ok = confirm("Remove this submission? You'll be able to resubmit afterward. This can't be undone.");
            if (!ok) return;
            removeBtn.disabled = true;
            try {
              await deleteDoc(doc(db, "submissions", subDoc.id));
              await afterOwnSubmissionWrite(subDoc.data().assignmentId);
              toast("Removed — you can resubmit now.");
              loadEverything();
            } catch (err) {
              alert("Couldn't remove submission: " + friendlyError(err));
              removeBtn.disabled = false;
            }
          });
        }

        const editBtn = row.querySelector("[data-edit-submission]");
        const editContainer = row.querySelector("[data-edit-container]");
        if (editBtn && editContainer) {
          editBtn.addEventListener("click", () => {
            if (editContainer.dataset.open === "true") return;
            const s = subDoc.data();
            // Legacy submissions saved before multi-page support have a
            // single photoData string instead of photoPages[] - fall back
            // so editing/re-saving one doesn't silently drop that photo.
            const existingPhotos = s.photoPages || (s.photoData ? [s.photoData] : []);
            pendingPhotos.set(aDoc.id, [...existingPhotos]);
            editContainer.innerHTML = renderSubmitForm(aDoc.id, a, {
              id: subDoc.id,
              link: s.link || "",
              photoPages: existingPhotos,
              code: s.code || "",
              demoLink: s.demoLink || "",
            });
            editContainer.dataset.open = "true";
            editBtn.disabled = true;
            renderPhotoThumbs(aDoc.id);
            wireSubmitForm(editContainer.querySelector(".submit-form"));
            const photoInput = editContainer.querySelector(".submission-photo");
            if (photoInput) wirePhotoInput(photoInput);
            const codeFileInput = editContainer.querySelector(".submission-code-file");
            if (codeFileInput) wireCodeFileInput(codeFileInput);
            const runBtn = editContainer.querySelector(".submission-run");
            if (runBtn) wireRunButton(runBtn);
            highlightWithin(editContainer);
            editContainer.querySelector("[data-cancel-edit]")?.addEventListener("click", () => {
              editContainer.innerHTML = "";
              editContainer.dataset.open = "false";
              editBtn.disabled = false;
              pendingPhotos.delete(aDoc.id);
              pendingCodeOutput.delete(aDoc.id);
            });
          });
        }
      }
    }
  }

  // Mark every section shown this load as seen "now", so this visit's
  // assignments won't read as New next time (and first-seen sections get a
  // baseline). Written after the render loop so the isNew checks above still
  // compare against the previous visit's timestamps.
  for (const sectionId of new Set(allADocs.map((d) => d.data().sectionId))) {
    seen[sectionId] = Date.now();
  }
  saveAssignmentsSeen(seen);

  // Managed topic order per subject: read each enrolled section's ordered
  // `topics` array (from the section docs already read above) and merge
  // per subject. Rules allow a single-doc get on sections. Falls back to the
  // current first-seen order for any section without topics.
  const topicOrderBySubject = new Map();
  // Section docs were already read by getHiddenSectionIds() - reused, not re-fetched.
  const shownSections = new Set(visibleSectionIds);
  for (const sd of hiddenInfo.sectionDocs) {
    if (!shownSections.has(sd.id)) continue;
    const subj = sectionToSubject.get(sd.id) || "Other";
    if (!topicOrderBySubject.has(subj)) topicOrderBySubject.set(subj, []);
    const arr = topicOrderBySubject.get(subj);
    (Array.isArray(sd.data().topics) ? sd.data().topics : []).forEach((t) => { if (!arr.includes(t)) arr.push(t); });
  }

  // The outline / Up next / resubmission callout cover assignments and
  // materials only - quizzes have their own tab.
  const nonQuizBySubject = new Map([...assignmentsBySubject].map(([k, v]) => [k, v.filter((d) => !isQuizAssignment(d.data()))]));
  renderOutline(nonQuizBySubject, subDocsByAssignment, topicOrderBySubject, doneMaterialIds);
  renderUpNext(nonQuizBySubject, subDocsByAssignment, doneMaterialIds);
  renderNeedsResubmission(nonQuizBySubject, subDocsByAssignment);
  updateQuizTabCount(quizzesToTake);
  if (quizzesToTake > 0) {
    el("assignment-empty")?.insertAdjacentHTML("afterbegin",
      `<button type="button" class="quiz-nudge" data-student-tab="quizzes">&#128221; You have ${quizzesToTake} quiz${quizzesToTake === 1 ? "" : "zes"} to take &rarr; open Quizzes</button>`);
  }
  attachSubmitHandlers();
  highlightWithin(el("assignments-list"));
  filterAssignments();
}

// One status per outline item / Up-next row, in student words. Returns
// { key, label } where key picks the chip colour (.chip-<key>).
function itemStatus(a, subDoc, isMaterialDone, assignmentId) {
  if (a.type === "material") return isMaterialDone ? { key: "done", label: "Done ✓" } : { key: "material", label: "Read" };
  const queued = assignmentId ? queuedByAssignment.get(assignmentId) : null;
  if (queued) return queued.status === "failed"
    ? { key: "failed", label: "Needs attention" }
    : { key: "queued", label: "Waiting to send" };
  if (subDoc) {
    const st = subDoc.data().status;
    if (st === "published") return { key: "done", label: "Graded ✓" };
    if (st === "returned") return { key: "returned", label: "Fix & resubmit" };
    return { key: "submitted", label: "Submitted" };
  }
  if (isPastDue(a)) return { key: "missing", label: "Missing" };
  if (a.dueDate) {
    const days = Math.ceil((new Date(a.dueDate + "T23:59:59+08:00").getTime() - Date.now()) / 86400000);
    if (days <= 3) return { key: "soon", label: days <= 0 ? "Due today" : `Due in ${days}d` };
  }
  return { key: "todo", label: "To do" };
}

// "Sep 26" from "2026-09-26" - compact due date for outline rows.
function shortDate(iso) {
  if (!iso) return "";
  const d = new Date(iso + "T00:00:00+08:00");
  return isNaN(d) ? iso : d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "Asia/Manila" });
}

// Course-outline sidebar: Subject -> Lesson -> item, each level a <details>
// dropdown so a student with many classes sees a short list of subjects and
// opens only the one they need. The subject summary carries the progress
// bar; each item shows a type icon (material vs graded work - two "Module 2"s
// are no longer indistinguishable), a short due date, and one status chip.
// Built entirely from data loadEverything() already fetched - no extra reads.
function renderOutline(assignmentsBySubject, subDocsByAssignment, topicOrderBySubject, doneMaterialIds = new Set()) {
  const body = el("course-outline-body");
  const outline = el("course-outline");
  const isPhone = window.matchMedia("(max-width: 640px)").matches;
  let html = "";
  let anyAssignments = false;
  let openedOne = false;
  navOrder = []; // rebuilt in outline display order; drives Prev/Next

  for (const [subjectName, aDocs] of assignmentsBySubject) {
    if (aDocs.length === 0) continue;
    anyAssignments = true;

    // Progress counts graded work only - materials are read-only and have no
    // submission, so they must not sit in the numerator or denominator (else
    // progress can never reach 100%).
    const gradable = aDocs.filter((d) => d.data().type !== "material");
    const done = gradable.filter((d) => subDocsByAssignment.get(d.id)).length;
    const pct = gradable.length ? Math.round((done / gradable.length) * 100) : 0;

    // Materials aren't graded, but the student can mark them done - shown as
    // its own chip so it never mixes into the graded progress.
    const materialDocs = aDocs.filter((d) => d.data().type === "material");
    const materialsDone = materialDocs.filter((d) => doneMaterialIds.has(d.id)).length;

    // Group this subject's assignments by lesson/topic.
    const byLesson = new Map();
    for (const d of aDocs) {
      const lesson = (d.data().lesson || "").trim() || "General";
      if (!byLesson.has(lesson)) byLesson.set(lesson, []);
      byLesson.get(lesson).push(d);
    }
    // Order the groups by the teacher's managed topic order first, then any
    // remaining (legacy/unmanaged) lessons in first-seen order.
    const managed = (topicOrderBySubject && topicOrderBySubject.get(subjectName)) || [];
    const orderedLessons = [];
    for (const t of managed) if (byLesson.has(t)) orderedLessons.push(t);
    for (const l of byLesson.keys()) if (!orderedLessons.includes(l)) orderedLessons.push(l);

    // Desktop opens the first subject that still has open graded work (or
    // unread materials); phones start fully collapsed.
    const hasOpenWork = gradable.some((d) => !subDocsByAssignment.get(d.id) && !isPastDue(d.data()))
      || materialsDone < materialDocs.length;
    const openSubject = !isPhone && !openedOne && hasOpenWork;
    if (openSubject) openedOne = true;

    html += `<details class="outline-subject" data-subject="${esc(subjectName)}"${openSubject ? " open" : ""}>
      <summary class="outline-subject-head">
        <span class="outline-subject-row">
          <strong class="outline-subject-name">${esc(subjectName)}</strong>
          <span class="outline-subject-counts">
            ${gradable.length ? `<span class="chip chip-${pct === 100 ? "done" : "todo"}" title="Graded work submitted">${done}/${gradable.length}</span>` : ""}
            ${materialDocs.length ? `<span class="chip chip-material" title="Materials read">&#128196; ${materialsDone}/${materialDocs.length}</span>` : ""}
          </span>
        </span>
        <span class="outline-progress"><span class="outline-progress-bar" style="width:${pct}%"></span></span>
      </summary>`;
    // A lone "General" group renders flat (no lesson dropdown) - labelling it
    // would just be noise.
    const flat = byLesson.size === 1 && orderedLessons[0] === "General";
    for (const lesson of orderedLessons) {
      const docs = byLesson.get(lesson);
      if (!flat) {
        html += `<details class="outline-lesson" open>
          <summary class="outline-lesson-head"><span>${esc(lesson)}</span><span class="muted">${docs.length}</span></summary>`;
      }
      for (const d of docs) {
        const a = d.data();
        const isMaterial = a.type === "material";
        const st = itemStatus(a, subDocsByAssignment.get(d.id), doneMaterialIds.has(d.id), d.id);
        navOrder.push({ id: d.id, subject: subjectName });
        html += `<button type="button" class="outline-item" data-jump="${d.id}" data-title="${esc(a.title)}">
          <span class="outline-item-icon" title="${isMaterial ? "Material (read)" : "Assignment (submit)"}" aria-hidden="true">${isMaterial ? "&#128196;" : "&#9998;"}</span>
          <span class="outline-item-main">
            <span class="outline-item-title">${esc(a.title)}</span>
            <span class="outline-item-meta">${isMaterial ? "Material" : (a.dueDate ? `Due ${esc(shortDate(a.dueDate))}` : "Assignment")}</span>
          </span>
          <span class="chip chip-${st.key}">${st.label}</span>
        </button>`;
      }
      if (!flat) html += `</details>`;
    }
    html += `</details>`;
  }

  body.innerHTML = html;
  outline.classList.toggle("hidden", !anyAssignments);
}

// Fills the (otherwise blank) detail panel with "Up next": unsubmitted,
// still-open assignments sorted by due date, then unread materials. Uses the
// wide right column on desktop instead of a lone "pick something" line. It
// hides as soon as an item is opened (openAssignment hides #assignment-empty).
function renderUpNext(assignmentsBySubject, subDocsByAssignment, doneMaterialIds) {
  const box = el("assignment-empty");
  if (!box) return;
  // Unsubmitted open assignments now live in the "Needs your attention" box at
  // the top, so Up next lists only unread materials (no item shown twice).
  const toRead = [];
  for (const [subjectName, aDocs] of assignmentsBySubject) {
    for (const d of aDocs) {
      const a = d.data();
      if (a.type === "material" && !doneMaterialIds.has(d.id)) toRead.push({ d, a, subjectName });
    }
  }
  const rows = toRead.slice(0, 8);
  if (!rows.length) {
    box.className = "muted";
    box.innerHTML = "Nothing left to read. Pick anything from the course outline to review it; open work is listed in the box above.";
    return;
  }
  box.className = "card up-next";
  box.innerHTML = `
    <h3 style="margin-top:0;">Up next</h3>
    <p class="muted" style="margin-top:0;">Materials to read. Or pick anything from the course outline.</p>
    <div class="up-next-list">
      ${rows.map(({ d, a, subjectName }) => {
        const st = itemStatus(a, null, false);
        return `<div class="up-next-row">
          <span class="outline-item-icon" aria-hidden="true">${a.type === "material" ? "&#128196;" : "&#9998;"}</span>
          <div class="up-next-main">
            <strong>${esc(a.title)}</strong>
            <div class="muted">${esc(subjectName)}${a.lesson ? ` · ${esc(a.lesson)}` : ""}${a.dueDate ? ` · due ${esc(shortDate(a.dueDate))}` : ""}</div>
          </div>
          <span class="chip chip-${st.key}">${st.label}</span>
          <button type="button" data-upnext-jump="${d.id}">Open</button>
        </div>`;
      }).join("")}
    </div>`;
  box.querySelectorAll("[data-upnext-jump]").forEach((b) =>
    b.addEventListener("click", () => openAssignment(b.dataset.upnextJump)));
}

// Pinned "Needs your attention" box at the very top of the dashboard: every
// item that needs student action, in three groups - Returned (teacher sent it
// back; Resubmit), Missing (past due, nothing submitted) and To do (open, not
// submitted, soonest due first). Statuses come from itemStatus()/isPastDue(),
// the same logic as the outline sidebar, so the two always agree. Materials and
// quizzes are excluded (callers pass the non-quiz, current-term map). Built
// entirely from data loadEverything() already fetched - no extra reads. Hidden
// when all groups are empty. Each group shows 5, then "Show all (N)".
const ATTN_LIMIT = 5;
const attnExpanded = new Set();
function renderNeedsResubmission(assignmentsBySubject, subDocsByAssignment) {
  const box = el("needs-resubmission");
  if (!box) return;
  const groups = { returned: [], missing: [], todo: [] };
  for (const [subjectName, aDocs] of assignmentsBySubject) {
    for (const aDoc of aDocs) {
      const a = aDoc.data();
      if (a.type === "material") continue;
      const sub = subDocsByAssignment.get(aDoc.id);
      const st = itemStatus(a, sub, false, aDoc.id);
      const row = { id: aDoc.id, title: a.title, subjectName, due: a.dueDate || "", note: sub?.data().finalGrade?.feedback || "" };
      if (st.key === "returned") groups.returned.push(row);
      else if (st.key === "missing") groups.missing.push(row);
      else if (!sub && (st.key === "todo" || st.key === "soon")) groups.todo.push(row);
    }
  }
  const byDue = (x, y) => (x.due || "9999").localeCompare(y.due || "9999");
  groups.missing.sort(byDue);
  groups.todo.sort(byDue);
  const total = groups.returned.length + groups.missing.length + groups.todo.length;
  if (total === 0) {
    box.className = "hidden";
    box.innerHTML = "";
    return;
  }
  const META = {
    returned: { label: "Returned", chip: "returned", btn: "Resubmit", blurb: "Your teacher sent these back for changes. They are <strong>not done yet</strong> - fix and resubmit." },
    missing: { label: "Missing", chip: "missing", btn: "Open", blurb: "Past the due date with nothing submitted. Open to see if late work is still accepted." },
    todo: { label: "To do", chip: "todo", btn: "Open", blurb: "Open work, soonest due first." },
  };
  const card = (key, r) => `
    <div class="card attn-card">
      <div class="attn-main">
        <strong>${esc(r.title)}</strong> <span class="muted">${esc(r.subjectName)}${r.due ? ` &middot; due ${esc(shortDate(r.due))}` : ""}</span>
        ${r.note ? `<p class="muted" style="margin:0.3rem 0 0;">Teacher note: ${esc(r.note)}</p>` : ""}
      </div>
      <span class="chip chip-${META[key].chip}">${META[key].label}</span>
      <button type="button" data-attn-jump="${esc(r.id)}" data-attn-kind="${key}">${META[key].btn}</button>
    </div>`;
  const section = (key) => {
    const rows = groups[key];
    if (!rows.length) return "";
    const open = attnExpanded.has(key);
    const shown = open ? rows : rows.slice(0, ATTN_LIMIT);
    return `<div class="attn-group">
      <h3 class="attn-group-title">${META[key].label} <span class="status-returned">${rows.length}</span></h3>
      <p class="muted" style="margin:0 0 0.5rem;">${META[key].blurb}</p>
      ${shown.map((r) => card(key, r)).join("")}
      ${rows.length > ATTN_LIMIT ? `<button type="button" class="secondary" data-attn-toggle="${key}">${open ? "Show fewer" : `Show all (${rows.length})`}</button>` : ""}
    </div>`;
  };
  box.className = "card attn-box";
  box.style.borderColor = "#b91c1c";
  box.innerHTML = `
    <h2 style="margin-top:0;">Needs your attention <span class="status-returned">${total}</span></h2>
    ${section("returned")}${section("missing")}${section("todo")}`;
  box.querySelectorAll("[data-attn-toggle]").forEach((b) =>
    b.addEventListener("click", () => {
      const k = b.dataset.attnToggle;
      if (attnExpanded.has(k)) attnExpanded.delete(k); else attnExpanded.add(k);
      renderNeedsResubmission(assignmentsBySubject, subDocsByAssignment);
    }));
  box.querySelectorAll("[data-attn-jump]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.dataset.attnJump;
      openAssignment(id);
      if (b.dataset.attnKind === "returned") {
        // Open the card's edit form straight away so the student lands on the
        // fields to change, not just the read-only card.
        const c = el("assignments-list").querySelector(`[data-assignment-id="${id}"]`);
        c?.querySelector("[data-edit-submission]")?.click();
      }
    }));
}

// Minimal HTML-escape for text interpolated into the outline markup
// (subject/lesson/title come from teacher input).

// One delegated click handler: open the clicked assignment in the detail
// panel (the outline is the page's primary navigation now - cards stay
// hidden until opened from here).
el("course-outline").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-jump]");
  if (!btn) return;
  openAssignment(btn.dataset.jump);
});

// Flat list of {id, subject} in outline display order, rebuilt by
// renderOutline(). Drives the Prev/Next stepper, which steps within the
// current subject.
let navOrder = [];

// Prev/Next bar for the open item, scoped to its subject so "x of N" is
// meaningful. Re-rendered on every openAssignment(); onclick (not
// addEventListener) so handlers never stack across renders.
function renderAssignmentNav(assignmentId) {
  const nav = el("assignment-nav");
  if (!nav) return;
  const idx = navOrder.findIndex((it) => it.id === assignmentId);
  if (idx === -1) { nav.classList.add("hidden"); nav.innerHTML = ""; return; }
  const subject = navOrder[idx].subject;
  const siblings = navOrder.filter((it) => it.subject === subject);
  const pos = siblings.findIndex((it) => it.id === assignmentId);
  const prev = siblings[pos - 1];
  const next = siblings[pos + 1];
  nav.classList.remove("hidden");
  nav.style.cssText = "display:flex; align-items:center; justify-content:space-between; gap:0.5rem; margin-top:0.75rem;";
  nav.innerHTML = `
    <button type="button" class="secondary" data-nav-prev ${prev ? "" : "disabled"}>&#8249; Prev</button>
    <span class="muted">${pos + 1} of ${siblings.length}</span>
    <button type="button" class="secondary" data-nav-next ${next ? "" : "disabled"}>Next &#8250;</button>`;
  nav.querySelector("[data-nav-prev]").onclick = prev ? () => openAssignment(prev.id) : null;
  nav.querySelector("[data-nav-next]").onclick = next ? () => openAssignment(next.id) : null;
}

// Reveal only the chosen assignment's card, hide the rest and the
// empty-state prompt, and mark its outline item active.
function openAssignment(assignmentId) {
  const list = el("assignments-list");
  const card = list.querySelector(`[data-assignment-id="${assignmentId}"]`);
  if (!card) return;
  // The list lives in #assignments-panel; a remembered Quizzes tab hides it, so Open would do nothing visible.
  if (el("assignments-panel")?.classList.contains("hidden")) setStudentTab("assignments");
  list.querySelectorAll(".card.is-open").forEach((c) => c.classList.remove("is-open"));
  card.classList.add("is-open");
  el("assignment-empty")?.classList.add("hidden");
  const body = el("course-outline-body");
  body.querySelectorAll(".outline-item.active").forEach((b) => b.classList.remove("active"));
  const item = body.querySelector(`[data-jump="${assignmentId}"]`);
  if (item) {
    item.classList.add("active");
    // Expand the item's subject + lesson dropdowns so the active row is visible.
    for (let p = item.parentElement; p && p !== body; p = p.parentElement) {
      if (p.tagName === "DETAILS") p.open = true;
    }
  }
  // On a phone the outline sits above the detail panel (a real collapsible
  // <details> there), so opening an assignment should take the student
  // straight to it: collapse the outline and scroll the card to the top so
  // its instructions are what's on screen. Desktop keeps the sticky sidebar
  // open (its summary isn't an interactive toggle there), so only touch
  // .open on mobile.
  if (window.matchMedia("(max-width: 640px)").matches) {
    el("course-outline").open = false;
  }
  renderAssignmentNav(assignmentId);
  syncScreenshotBlock();
  card.scrollIntoView({ behavior: "smooth", block: "start" });
}

// Android app only (no-op in browsers): screenshots/recordings come out black
// while a module (material) card or a quiz is on screen. Everything else stays
// screenshot-able so students can still send the teacher error screenshots.
function syncScreenshotBlock() {
  const moduleOpen = !el("assignments-panel")?.classList.contains("hidden")
    && !!el("assignments-list")?.querySelector(".card.is-open[data-material], .card.is-open[data-protected]");
  setScreenshotBlock(moduleOpen || document.body.classList.contains("quiz-open"));
}

// Client-side only - the outline is the navigation now, so search narrows the
// outline items (not the hidden cards). Hides non-matching items and any
// subject group left with nothing to show.
function filterAssignments() {
  const q = el("assignment-search").value.trim().toLowerCase();
  el("course-outline-body").querySelectorAll(".outline-subject").forEach((group) => {
    const subjectName = (group.querySelector(".outline-subject-head strong")?.textContent || "").toLowerCase();
    let anyVisible = false;
    group.querySelectorAll(".outline-item").forEach((item) => {
      // Match on the title (data-title), not textContent - that now also
      // carries the status chip/due text, which would give false hits.
      const title = (item.dataset.title || "").toLowerCase();
      const match = !q || title.includes(q) || subjectName.includes(q);
      item.classList.toggle("hidden", !match);
      if (match) anyVisible = true;
    });
    // Hide lesson dropdowns left empty, and expand everything with a hit
    // while searching so matches aren't buried inside closed dropdowns.
    group.querySelectorAll(".outline-lesson").forEach((lesson) => {
      const any = !!lesson.querySelector(".outline-item:not(.hidden)");
      lesson.classList.toggle("hidden", !any);
      if (q && any) lesson.open = true;
    });
    group.classList.toggle("hidden", !anyVisible);
    if (q && anyVisible) group.open = true;
  });
}
el("assignment-search").addEventListener("input", filterAssignments);

// "⋯" overflow menus are plain <details>: close any open one when the user
// clicks elsewhere (or opens another), so they behave like a dropdown.
document.addEventListener("click", (e) => {
  document.querySelectorAll("details.menu[open]").forEach((m) => {
    if (!m.contains(e.target)) m.removeAttribute("open");
  });
});

// Show the teacher's lesson material inline on the assignment card.
// Teachers attach it either in the dedicated "Instructions file" field
// (a.instructionsLink) OR by pasting a link straight into the instructions
// text (a.instructions) - handle both, in the taller "material" reading
// pane, and never render the same file twice (dedupe by embed URL so a link
// present in both places shows once).
// Instructions text for a card. A protected file's Drive link would otherwise
// print as raw text (a way to open the file directly), so links are removed.
function instructionsText(a) {
  if (!a.instructions) return "";
  return a.protectFile ? a.instructions.replace(/https?:\/\/[^\s<>"')]+/g, "").trim() : a.instructions;
}

// Faint name + email tiled over a protected file (pointer-events: none, so the
// PDF still scrolls). A leaked screenshot then shows whose it is.
function moduleWatermark() {
  const who = esc(currentUser?.displayName || "") + " &middot; " + esc(currentUser?.email || "");
  return `<div class="module-watermark" aria-hidden="true">${Array.from({ length: 30 }, () => `<span>${who}</span>`).join("")}</div>`;
}

function materialBlock(a) {
  // Protected file: Android browsers must use the app (where screenshots are
  // blocked); everyone else gets a watermarked viewer with no open/download links.
  if (a.protectFile) {
    if (isAndroid() && !isLmsApp()) return renderGetAppGate("module");
    const url = a.instructionsLink || extractFirstEmbeddableUrl(a.instructions);
    if (!url) return "";
    return `<div class="material-viewer"><div class="material-viewer-head"><strong>Lesson material</strong></div>
      <div class="module-protect">${embedBlockFor(url, { variant: "material", bare: true, label: "Lesson material" })}${moduleWatermark()}</div>
      <div class="muted" style="padding:0.55rem 0.9rem; border-top:1px solid var(--gray-border); font-size:0.9em;">Can't see the preview? Tell your teacher.</div></div>`;
  }
  const sources = [
    [a.instructionsLink || null, "Instructions file"],
    [extractFirstEmbeddableUrl(a.instructions), "Lesson material"],
  ];
  const seen = new Set();
  let html = "";
  for (const [url, label] of sources) {
    if (!url) continue;
    const embedded = toEmbedUrl(url); // non-null => embedBlockFor renders an iframe
    const key = embedded || url;
    if (seen.has(key)) continue;
    seen.add(key);
    // A titled viewer card: header (label + a full-screen "Open" link) over
    // the document, rendered open and inline so the student can just read it.
    // The Open link matters most on a phone, where Google Drive's own inline
    // viewer is cramped - it's the escape to a full readable view. For a
    // non-embeddable link, embedBlockFor's own <a> fallback is the body, so
    // the header stays just the label.
    const body = embedBlockFor(url, { variant: "material", label });
    // Offline reading: a direct Drive/Docs download link, unless the teacher
    // unticked "Allow students to download" (missing field = allowed).
    const dl = a.allowDownload !== false ? toDownloadUrl(url) : null;
    const dlBtn = dl ? `<a class="material-download" href="${dl}" target="_blank" rel="noopener" title="Save it while you have signal, then read it offline">&#11015; Download</a>` : "";
    const head = embedded
      ? `<div class="material-viewer-head"><strong>${label}</strong>${dlBtn}<a href="${url}" target="_blank" rel="noopener">Open &#8599;</a>${openInChromeButton(url)}</div>`
      : `<div class="material-viewer-head"><strong>${label}</strong>${dlBtn}</div>`;
    // Explicit escape hatch under the embed - a Drive preview can render blank
    // or dark (system dark mode) inside its cross-origin frame, which we can't
    // restyle, so give the student a one-tap way to open the real file.
    // The iPhone Drive card (embedBlockFor) is already one big Open button.
    const foot = embedded && !usesIosFileCard(url)
      ? `<div class="muted" style="padding:0.55rem 0.9rem; border-top:1px solid var(--gray-border); font-size:0.9em;">Can't see the preview? <a href="${url}" target="_blank" rel="noopener">Open it directly &#8599;</a>${openInChromeButton(url)}</div>`
      : "";
    html += `<div class="material-viewer">${head}${body}${foot}</div>`;
  }
  return html;
}

// Submissions graded before this session's switch to single-score grading
// have the old finalGrade.scorePerCriterion shape (no .score), and their
// assignment predates totalPoints entirely - show a plain "Graded" instead
// of "undefined / undefined" for those.
function renderResult(s, a) {
  const hasScore = s.finalGrade?.score !== undefined && a?.totalPoints !== undefined;
  const scoreLine = hasScore ? `${s.finalGrade.score} / ${a.totalPoints}` : "Graded";
  const note = penaltyNote(a?.totalPoints, s.returnCount);
  return `<div class="card"><p><strong>${scoreLine}</strong></p>${note ? `<p class="muted" data-cap-note>${note}</p>` : ""}<p>${s.finalGrade?.feedback || ""}</p></div>`;
}

// Read-only recap of what the student turned in (link and/or photo pages),
// shown on their own card in every state so they can see/verify their
// submitted work - previously the card showed status only, never the content.
// Reuses embedBlockFor() (same iframe-or-link fallback as the lesson
// material); photos link out full-size, no remove control (that's the
// separate editable submit form).
// Tapping a photo used to open the raw data:image URL in a new tab, which
// Chrome blocks (blank grey page). Show it in-page instead, same lightbox as
// js/teacher.js openPhotoLightbox(). Event delegation: wired once, works for
// every [data-photo-src] thumbnail rendered later.
function openPhotoLightbox(src, label) {
  const box = document.getElementById("photo-lightbox");
  const img = document.getElementById("photo-lightbox-img");
  if (!box || !img) return;
  img.src = src;
  img.alt = label || "";
  box.classList.remove("hidden");
}
document.getElementById("photo-lightbox-close")?.addEventListener("click", () =>
  document.getElementById("photo-lightbox").classList.add("hidden"));
document.getElementById("photo-lightbox")?.addEventListener("click", (e) => {
  if (e.target.id === "photo-lightbox") e.currentTarget.classList.add("hidden");
});
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-photo-src]");
  if (btn) openPhotoLightbox(btn.dataset.photoSrc, btn.title);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") document.getElementById("photo-lightbox")?.classList.add("hidden");
});

function renderSubmittedWork(s, a = null) {
  const parts = [];
  if (s.code) {
    parts.push(codeBlockHtml(s.code, CODE_LANGS[langOf(a)].hl));
    if (s.codeOutput) {
      parts.push(`<div class="muted">Output when you last ran it</div><pre class="code-output">${esc(s.codeOutput)}</pre>`);
    }
  }
  if (s.link) parts.push(embedBlockFor(s.link, { label: "Open your submission" }));
  if (s.demoLink) parts.push(embedBlockFor(s.demoLink, { label: "Open your demo video" }));
  const photos = (s.photoPages && s.photoPages.length > 0)
    ? s.photoPages
    : (s.photoData ? [s.photoData] : []); // legacy single-photo submissions
  if (photos.length > 0) {
    parts.push(`<div class="photo-thumbs">${photos.map((p, i) =>
      `<button type="button" class="photo-thumb-btn" data-photo-src="${esc(p)}" title="page ${i + 1}"><img src="${esc(p)}" alt="page ${i + 1}" /></button>`).join("")}</div>`);
  }
  if (photos.length === 0 && s.photosRemovedAt) {
    // The teacher saved the photos to a ZIP and freed database space (graded work only).
    parts.push(`<div class="muted">Photos archived by teacher (${Number(s.photosRemovedCount) || 0} page${Number(s.photosRemovedCount) === 1 ? "" : "s"}).</div>`);
  }
  if (parts.length === 0) return "";
  return `<div class="submitted-work"><div class="muted">Your submission</div>${parts.join("")}</div>`;
}

const LINK_HINTS = {
  document: "Paste a Google Doc/PDF link, shared as \"anyone with the link can view\"",
  code: "Optional: paste a GitHub Gist or Google Doc link instead of (or as well as) the code box above",
  image: "Paste a Drive or Google Slides link, shared as \"anyone with the link can view\"",
  video: "Paste a YouTube link (unlisted is fine)",
  project: "GitHub repo or Drive folder shared as \"anyone with the link can view\". Add screenshots below if you like.",
};

// Multiple photos share one Firestore document's 1MiB cap, so each photo
// gets a slice of it - MAX_PHOTOS * PER_PHOTO_MAX_LEN (15 * 48,000 =
// 720,000 chars) stays well under the 1,048,576-byte doc cap. Lowered from
// 64,000 (2026-11) to shrink stored submissions ~25% on the 1 GiB Spark quota;
// older submissions with bigger pages still save, they just can't grow. Photos
// are WebP where the browser can encode it (~30% smaller than JPEG at the same
// sharpness). If dense handwriting becomes unreadable, raise this to 52000.
const MAX_PHOTOS = 15;
const PER_PHOTO_MAX_LEN = 48000;

// iOS Safari can't ENCODE WebP - toDataURL("image/webp") silently returns a
// PNG there - so check the actual output once and fall back to JPEG.
let photoMimeCache = null;
function photoMime() {
  if (photoMimeCache) return photoMimeCache;
  try {
    const c = document.createElement("canvas");
    c.width = c.height = 1;
    photoMimeCache = c.toDataURL("image/webp").startsWith("data:image/webp") ? "image/webp" : "image/jpeg";
  } catch {
    photoMimeCache = "image/jpeg";
  }
  return photoMimeCache;
}

function renderSubmitForm(assignmentId, assignment, prefill = null) {
  const type = assignment?.allowedFileTypes;
  const lang = langOf(assignment);
  const info = CODE_LANGS[lang];
  const photoBlock = (type === "image" || type === "document" || type === "project") ? `
      <label>Or take/upload photos (up to ${MAX_PHOTOS} pages - select several at once in order, or add one at a time)</label>
      <input type="file" accept="image/*" multiple class="submission-photo" data-assignment="${assignmentId}" />
      <div class="photo-thumbs" data-thumbs="${assignmentId}"></div>
      <p class="muted">Each photo is compressed and saved directly - skip the link above if you use this. For full-quality photos, check if your teacher gave a shared folder link in the Instructions above - upload there instead and paste that file's link.</p>` : "";
  // For "code" assignments the primary path is pasting the source straight
  // into the app (saved as text - no Storage), with a Run button that
  // executes it via the free public Wandbox runner (js/runner.js), or a
  // sandboxed Preview for web pages. The link field below stays as an
  // optional alternative (Gist/Doc).
  const codeValue = esc(prefill?.code || (prefill ? "" : assignment?.starterCode || ""));
  const codeBlock = (type === "code") ? `
      <label>Your ${esc(info.label)} code</label>
      <textarea class="submission-code" data-assignment="${assignmentId}" data-lang="${lang}" rows="12" spellcheck="false" placeholder="${esc(info.placeholder)}">${codeValue}</textarea>
      <input type="file" accept="${info.accept}" class="submission-code-file" data-assignment="${assignmentId}" />
      <p class="muted">${esc(info.hint)}</p>
      ${info.mode === "run" ? `
      <label>Program input (optional - what you would type when the program asks, one answer per line)</label>
      <textarea class="submission-stdin code-stdin" rows="2" spellcheck="false"></textarea>` : ""}
      <div class="code-run">
        <button type="button" class="secondary submission-run" data-assignment="${assignmentId}" data-lang="${lang}">${info.mode === "preview" ? "&#128065; Preview" : "&#9654; Run"}</button>
        <span class="muted run-note">${info.mode === "preview"
          ? "Your page shows below, only on this device."
          : "Runs on a free public code runner (wandbox.org) - your code is sent there to execute."}</span>
      </div>
      <pre class="code-output hidden" data-output="${assignmentId}"></pre>
      <div class="hidden" data-preview="${assignmentId}"></div>` : "";
  const demoValue = prefill?.demoLink ? ` value="${String(prefill.demoLink).replace(/"/g, "&quot;")}"` : "";
  const demoBlock = (type === "project") ? `
      <label>Demo video link (YouTube unlisted or Drive, "anyone with the link")</label>
      <input type="url" class="submission-demo" placeholder="https://youtu.be/..."${demoValue} />
      <p class="muted">Record your screen while you show your project working, 1-3 minutes.</p>` : "";
  // prefill: { id, link, photoPages, code, demoLink } - present only when editing an
  // existing submission in place, never on the normal blank first-submit form.
  const submissionAttr = prefill ? ` data-submission="${prefill.id}"` : "";
  const linkValue = prefill?.link ? ` value="${String(prefill.link).replace(/"/g, "&quot;")}"` : "";
  const cancelBtn = prefill ? ` <button type="button" class="secondary" data-cancel-edit>Cancel</button>` : "";
  return `
    <form class="submit-form" data-assignment="${assignmentId}"${submissionAttr}>
      ${codeBlock}
      <label>${type === "code" ? "Or a submission link (optional)" : type === "project" ? "Project link (GitHub repo or shared Drive folder)" : "Submission link"}</label>
      <input type="url" class="submission-link" placeholder="https://..."${linkValue} />
      <p class="muted">${LINK_HINTS[type] || "Paste a shareable link"}</p>
      ${demoBlock}
      ${photoBlock}
      <button type="submit">${prefill ? "Save changes" : "Submit"}</button>${cancelBtn}
    </form>`;
}

// Resizes/compresses a photo client-side so it fits in a Firestore document
// (1MiB doc cap) - there's no Storage in this app, the photo is saved
// straight into the submission doc as a base64 data URL. Shrinks dimensions
// first, then quality, until the encoded string is comfortably under maxLen.
// Samsung/iPhone cameras with "High efficiency pictures" save HEIC, which
// Chrome/Android can't decode in an <img> at all - that was the "Couldn't
// read that photo." students hit. heic2any (libheif in the browser, ~1.3MB)
// is lazy-loaded only when a photo fails to decode and looks like HEIC.
const HEIC2ANY_CDN_URL = "https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js";
let heic2anyPromise = null;
function loadHeic2any() {
  if (!heic2anyPromise) {
    heic2anyPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = HEIC2ANY_CDN_URL;
      script.onload = () => resolve(window.heic2any);
      script.onerror = () => { heic2anyPromise = null; reject(new Error("load failed")); };
      document.head.appendChild(script);
    });
  }
  return heic2anyPromise;
}

function looksLikeHeic(file) {
  return /hei[cf]/i.test(file.type || "") || /\.hei[cf]$/i.test(file.name || "");
}

// Decodes a picked photo to something drawImage() accepts. Uses an object
// URL (not a base64 FileReader data URL - a 108MP photo as base64 ran phones
// out of memory), then createImageBitmap, then HEIC conversion.
function decodeViaImg(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("decode failed")); };
    img.src = url;
  });
}

async function decodePhoto(file) {
  try { return await decodeViaImg(file); } catch { /* try the next decoder */ }
  if (typeof createImageBitmap === "function") {
    try { return await createImageBitmap(file); } catch { /* try the next decoder */ }
  }
  // HEIC files sometimes arrive with an empty type, so try conversion for
  // any undecodable photo, but word the error by what it looked like.
  try {
    const heic2any = await loadHeic2any();
    const out = await heic2any({ blob: file, toType: "image/jpeg", quality: 0.9 });
    return await decodeViaImg(Array.isArray(out) ? out[0] : out);
  } catch { /* fall through to a friendly error */ }
  if (looksLikeHeic(file)) {
    throw new Error("This photo is in HEIC format, which the browser can't open. In your Camera settings turn off \"High efficiency pictures\", or take a screenshot of the photo and add the screenshot instead.");
  }
  throw new Error("Couldn't open that photo. If it's from Google Photos or another cloud app, download it to the phone first, or take the picture with the Camera button instead.");
}

async function compressImage(file, maxLen = PER_PHOTO_MAX_LEN) {
  const MAX_DATA_URL_LEN = maxLen;
  const img = await decodePhoto(file);
  try {
    // Try progressively smaller max dimensions; at each, drop quality
    // to a floor. Accept the first result that fits under MAX_DATA_URL_LEN.
    // Dense document/handwriting photos (e.g. a full ADM page) can exceed
    // the per-photo size cap even at 1280px + minimum quality, so stepping
    // the DIMENSIONS down - not just quality - is what makes them fit
    // instead of failing outright. Only ever shrinks, never upscales.
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const mime = photoMime();
    for (const maxDim of [1280, 1024, 800, 640]) {
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        const scale = maxDim / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      canvas.width = width;
      canvas.height = height;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);

      let quality = 0.8;
      let dataUrl = canvas.toDataURL(mime, quality);
      while (dataUrl.length > MAX_DATA_URL_LEN && quality > 0.3) {
        quality -= 0.1;
        dataUrl = canvas.toDataURL(mime, quality);
      }
      if (dataUrl.length <= MAX_DATA_URL_LEN) return dataUrl;
    }
    throw new Error("Photo is too large even after compression - try a simpler/lighter shot.");
  } finally {
    if (typeof img.close === "function") img.close(); // ImageBitmap memory
  }
}

// assignmentId -> string[] of already-compressed photo data URLs, in the
// order the student added them (i.e. page order).
const pendingPhotos = new Map();

// assignmentId -> the text output of the student's most recent "Run" for a
// code assignment, saved onto the submission (codeOutput) so the teacher sees
// what the program printed. Cleared once the submission is saved.
const pendingCodeOutput = new Map();

// assignmentId -> assignment data, refreshed every loadEverything() - lets
// the submit-form handler below (wired up once, reused across renders) look
// up an assignment's ownerEmail without a re-fetch at submit time.
const assignmentsById = new Map();

function renderPhotoThumbs(assignmentId) {
  const container = document.querySelector(`[data-thumbs="${assignmentId}"]`);
  if (!container) return;
  const photos = pendingPhotos.get(assignmentId) || [];
  container.innerHTML = photos.map((src, i) => `
    <div class="photo-thumb">
      <img src="${src}" />
      <button type="button" data-remove-photo="${i}">x</button>
    </div>`).join("");
  container.querySelectorAll("[data-remove-photo]").forEach((b) =>
    b.addEventListener("click", () => {
      photos.splice(Number(b.dataset.removePhoto), 1);
      renderPhotoThumbs(assignmentId);
    }));
}

function wirePhotoInput(input) {
  input.addEventListener("change", async () => {
    const assignmentId = input.dataset.assignment;
    const files = [...input.files];
    input.value = ""; // let the same input capture more pages next
    if (files.length === 0) return;

    const photos = pendingPhotos.get(assignmentId) || [];
    pendingPhotos.set(assignmentId, photos);

    const remaining = MAX_PHOTOS - photos.length;
    if (remaining <= 0) {
      alert(`Up to ${MAX_PHOTOS} pages only - remove one first if you need to swap.`);
      return;
    }
    const toAdd = files.slice(0, remaining);
    if (files.length > toAdd.length) {
      alert(`Only adding ${toAdd.length} of the ${files.length} you picked - up to ${MAX_PHOTOS} pages total.`);
    }

    // One at a time (not Promise.all) so pages land in the order picked,
    // and a bad photo partway through doesn't block the rest.
    for (const file of toAdd) {
      try {
        // Total budget, not just per-photo: an older submission being edited
        // can still hold 100k JPEG pages from before the 15-page change, and
        // the whole doc must stay under Firestore's 1MiB cap.
        const used = photos.reduce((sum, p) => sum + p.length, 0);
        const budget = Math.min(PER_PHOTO_MAX_LEN, MAX_PHOTOS * PER_PHOTO_MAX_LEN - used);
        if (budget < 20000) {
          alert("No room for more photos in this submission - remove a page first.");
          break;
        }
        const dataUrl = await compressImage(file, budget);
        photos.push(dataUrl);
        renderPhotoThumbs(assignmentId);
      } catch (err) {
        alert(err.message);
      }
    }
  });
}

// One submission doc per student per assignment: the id is derived from both,
// and firestore.rules requires exactly this id on create. A second "create"
// then lands on the existing doc (an update, which the rules limit), so a
// returned student can't dodge the late-resubmission penalty with a fresh doc.
function submissionDocId(assignmentId) {
  return `${assignmentId}_${currentUser.uid}`;
}

// Creates the student's submission doc. If the create is refused
// (permission-denied) the page is usually out of date about this assignment: a
// doc already exists at the deterministic id (another tab/device, or a retry
// after an earlier success the page never saw). Look at the real doc: still
// pending/returned -> redo it as the field-limited in-place update the rules
// allow (never lose the student's photos); anything else -> flag a stale state
// so the caller refreshes the lists and tells the student what is true now.
async function createSubmission(assignmentId, payload) {
  const ref = doc(db, "submissions", submissionDocId(assignmentId));
  try {
    await setDoc(ref, payload);
    return "created";
  } catch (err) {
    if (err?.code !== "permission-denied") throw err;
    let existing = null;
    try { existing = await getDoc(ref); } catch { throw err; }
    if (!existing.exists()) throw err; // genuinely not allowed (e.g. fake owner) - show the friendly error
    dirtySubSections.add(assignmentsById.get(assignmentId)?.sectionId || "*");
    const cur = existing.data();
    if (cur.studentUID === currentUser.uid && (cur.status === "pending" || cur.status === "returned")) {
      await updateDoc(ref, {
        link: payload.link,
        code: payload.code,
        codeOutput: payload.codeOutput,
        photoPages: payload.photoPages,
        ...(payload.demoLink !== undefined ? { demoLink: payload.demoLink } : {}),
        ...(payload.savedOffline ? { savedOffline: true, syncedAt: payload.syncedAt } : {}),
        status: "pending",
        submittedAt: payload.submittedAt ?? Date.now(),
      });
      return "updated";
    }
    const e = new Error("You already have a submission for this activity, so it was not changed. The page will refresh to show its current state.");
    e.stateChanged = true;
    throw e;
  }
}

function wireSubmitForm(form) {
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (readOnlyBlocked()) return;
    const assignmentId = form.dataset.assignment;
    const submissionId = form.dataset.submission || null; // present -> editing an existing doc in place

    // Backstop the deadline lock even if a stale form is somehow on screen.
    if (isPastDue(assignmentsById.get(assignmentId) || {})) {
      alert("Deadline passed — submissions are closed.");
      loadEverything();
      return;
    }
    // The Run button is also a <button> inside this form, so target the
    // submit one specifically rather than "the first button".
    const btn = form.querySelector('button[type="submit"]');
    const originalLabel = btn.textContent;
    const link = form.querySelector(".submission-link").value.trim();
    const codeEl = form.querySelector(".submission-code");
    let code = codeEl ? codeEl.value.trim() : "";
    // On a first submit, an untouched starter is not the student's work.
    const starter = String(assignmentsById.get(assignmentId)?.starterCode || "").trim();
    if (!submissionId && code && starter && code === starter) code = "";
    const codeOutput = code ? (pendingCodeOutput.get(assignmentId) || "") : "";
    const photoPages = pendingPhotos.get(assignmentId) || [];
    const demoEl = form.querySelector(".submission-demo");
    const demoLink = demoEl ? demoEl.value.trim() : "";
    const extra = demoEl ? { demoLink } : {}; // only project forms carry demoLink

    if (demoEl && !link) {
      alert("Add your project link (GitHub repo or Drive folder) first.");
      return;
    }

    if (!link && !code && !demoLink && photoPages.length === 0) {
      alert(codeEl ? "Write your own code (change the starter), add a link, or take a photo first." : "Add a link or take a photo first.");
      return;
    }

    btn.disabled = true;
    btn.textContent = submissionId ? "Saving..." : "Submitting...";

    // Editing re-queues it for review - always writes status back to
    // "pending", which also clears the "returned" teacher-note state on the
    // card, and refreshes submittedAt (the moment Submit was pressed, kept
    // as-is if the send has to wait for internet).
    // Assignments created before multi-teacher support have no ownerEmail -
    // those belong to the super admin (the one teacher that existed then).
    const item = {
      id: submissionId || submissionDocId(assignmentId),
      uid: currentUser.uid,
      assignmentId,
      mode: submissionId ? "edit" : "create",
      payload: submissionId
        ? { link, code, codeOutput, photoPages, ...extra, status: "pending", submittedAt: Date.now() }
        : {
            assignmentId,
            studentUID: currentUser.uid,
            studentName: currentUser.displayName || currentUser.email,
            link, code, codeOutput, photoPages, ...extra,
            status: "pending",
            submittedAt: Date.now(),
            ownerEmail: assignmentsById.get(assignmentId)?.ownerEmail || ADMIN_EMAIL,
          },
      title: assignmentsById.get(assignmentId)?.title || "",
      capturedAt: Date.now(),
      status: "pending",
      attempts: 0,
      lastError: null,
    };

    // 1) Save on the phone first (js/outbox.js), so nothing is lost if the
    //    connection drops or the page closes before the server answers.
    try {
      await outboxPut(item);
    } catch (err) {
      console.error("outbox save failed:", err);
      alert("Couldn't save your work on this phone (storage full or blocked). Free up some space, then try again.");
      btn.disabled = false;
      btn.textContent = originalLabel;
      return;
    }

    // 2) Try to send right away. Offline or slow: keep it saved, it sends by
    //    itself later (flushOutbox).
    const result = navigator.onLine === false ? "queued" : await sendQueued(item, { waited: false });
    if (result === "sent" || result === "queued") {
      pendingPhotos.delete(assignmentId);
      pendingCodeOutput.delete(assignmentId);
      toast(result === "sent"
        ? (submissionId ? "Saved — resubmitted for review." : "Submitted!")
        : "Saved on this phone. It will send by itself when you're online.");
      loadEverything().catch(showConnectionError);
      return;
    }
    // Refused by the server: behave as before (nothing stays queued).
    await outboxDelete(item.id).catch(() => {});
    if (result.err && result.err.stateChanged) {
      // The real state on the server differs from what this page showed.
      // Photos stay in pendingPhotos; reload the lists so the card is accurate.
      alert(result.err.message);
      loadEverything().catch(showConnectionError);
      return;
    }
    alert((submissionId ? "Save failed: " : "Submit failed: ") + friendlyError(result.err));
    btn.disabled = false;
    btn.textContent = originalLabel;
  });
}

// ---------- offline submit outbox (js/outbox.js) ----------
// Ids being sent right now, so a flush never races the submit button.
const sendingIds = new Set();
// id -> { capturedAt, write } for writes Firestore still holds. A timed-out
// write is NOT cancelled - the SDK keeps it and sends it when the connection
// returns - so a retry of the same saved copy waits on that write instead of
// queueing another full copy (photos included) behind it.
const inflightWrites = new Map();

// Sends one saved submission through the SAME write paths as an online submit
// (createSubmission's stale-page fallback and the field-limited edit), which
// is what protects a graded or returned submission from being overwritten.
// Returns "sent", "queued" (kept for later) or { err } (refused for good).
// waited=true marks it for the teacher as "Saved offline" with the server's
// arrival time (firestore.rules allows exactly these two extra fields).
async function sendQueued(item, { waited }) {
  if (sendingIds.has(item.id)) return "queued";
  sendingIds.add(item.id);
  try {
    let pending = inflightWrites.get(item.id);
    if (!pending || pending.capturedAt !== item.capturedAt) {
      const offlineFields = waited ? { savedOffline: true, syncedAt: serverTimestamp() } : {};
      const write = item.mode === "edit"
        ? updateDoc(doc(db, "submissions", item.id), { ...item.payload, ...offlineFields })
        : createSubmission(item.assignmentId, { ...item.payload, ...offlineFields });
      pending = { capturedAt: item.capturedAt, write };
      inflightWrites.set(item.id, pending);
      const forget = () => { if (inflightWrites.get(item.id) === pending) inflightWrites.delete(item.id); };
      write.then(forget, forget);
    }
    await withSendTimeout(pending.write);
    // Delete only the copy that was sent: a newer resubmit saved meanwhile
    // (different capturedAt) stays queued.
    const stored = await outboxGet(item.id).catch(() => null);
    if (stored && stored.capturedAt === item.capturedAt) {
      await outboxDelete(item.id).catch((e) => console.warn("outbox delete failed:", e));
    }
    await afterOwnSubmissionWrite(item.assignmentId);
    return "sent";
  } catch (err) {
    if (classifySendError(err) === "retry") {
      item.attempts = (item.attempts || 0) + 1;
      item.lastError = err?.code || err?.message || "offline";
      await outboxPut(item).catch((e) => console.warn("outbox update failed:", e));
      return "queued";
    }
    return { err };
  } finally {
    sendingIds.delete(item.id);
  }
}

let flushing = false;
let flushTimer = null;

// Sends every saved submission of the signed-in student, oldest first. Stops
// at the first "still offline" so a dead connection isn't hammered, and
// retries with backoff while anything is waiting. A refused item is marked
// "failed" and shown as "Needs attention" - never retried by itself.
async function flushOutbox() {
  // Offline: don't burn attempts (and block the "online" trigger for 20s on a
  // send that can't work) - the "online" event starts the next flush.
  if (flushing || viewCtx || !currentUser || navigator.onLine === false) return;
  flushing = true;
  clearTimeout(flushTimer);
  let sent = 0;
  let waiting = null;
  try {
    const items = (await outboxList(currentUser.uid))
      .filter((it) => it.status === "pending")
      .sort((x, y) => (x.capturedAt || 0) - (y.capturedAt || 0));
    for (const it of items) {
      const r = await sendQueued(it, { waited: true });
      if (r === "sent") { sent++; continue; }
      if (r === "queued") { waiting = it; break; }
      it.status = "failed";
      it.lastError = r.err?.stateChanged
        ? "your teacher already checked this activity, so it can't be changed"
        : friendlyError(r.err);
      await outboxPut(it).catch(() => {});
    }
  } catch (err) {
    console.warn("outbox flush failed:", err);
  } finally {
    flushing = false;
  }
  if (waiting) flushTimer = setTimeout(flushOutbox, backoffMs(waiting.attempts || 1));
  if (sent) {
    toast(sent === 1 ? "Your saved work was sent." : `Your ${sent} saved submissions were sent.`);
  }
  // Re-render when something changed and it's safe (never wipe typing).
  if (sent || offlineMode) refreshAfterReconnect();
}

// Reload the dashboard after work was sent or the connection came back. Right
// after a reconnect Firestore can still answer from its cache for a few
// seconds, which puts the page back in offline mode - so while the phone says
// it's online but the page is still offline, try again (10s, 20s, ... 60s;
// about 3.5 minutes in all). Also retried while the student is typing.
let reconnectTimer = null;
function refreshAfterReconnect(tries = 0) {
  clearTimeout(reconnectTimer);
  if (navigator.onLine === false || viewCtx) return;
  const busy = studentIsBusy();
  const again = () => { if ((offlineMode || busy) && tries < 6) reconnectTimer = setTimeout(() => refreshAfterReconnect(tries + 1), 10000 * (tries + 1)); };
  if (busy) { again(); return; } // never wipe typing
  const openId = el("assignments-list")?.querySelector(".card.is-open")?.dataset.assignmentId;
  pageCache = null;
  loadEverything()
    .then(() => { if (openId) openAssignment(openId); })
    .catch((err) => console.warn("reload after reconnect failed:", err))
    .finally(again);
}

function renderQueuedCard(a, q) {
  const failed = q.status === "failed";
  const photos = q.payload?.photoPages?.length || 0;
  const what = photos ? ` (${photos} photo${photos === 1 ? "" : "s"})` : "";
  return `
    <strong>${esc(a.title)}</strong>
    ${failed
      ? '<span class="chip chip-failed">&#9888; Needs attention</span>'
      : '<span class="chip chip-queued">&#9203; Waiting to send</span>'}
    <p class="queued-note">${failed
      ? `This couldn't be sent: ${esc(String(q.lastError || "the server refused it").replace(/[.\s]+$/, ""))}. Your saved copy is still on this phone.`
      : `Saved on this phone${what}. It will send by itself when you have internet. Open this page again when you have signal.`}</p>
    ${materialBlock(a)}
    <div class="queued-actions">
      <button type="button" class="secondary" data-outbox-send="${esc(q.id)}">${failed ? "Try again" : "Send now"}</button>
      <button type="button" class="secondary" data-outbox-remove="${esc(q.id)}">Remove saved copy</button>
    </div>`;
}

// Queued-card buttons (one delegated listener; cards re-render often).
el("assignments-list")?.addEventListener("click", async (e) => {
  const sendBtn = e.target.closest("[data-outbox-send]");
  const removeBtn = e.target.closest("[data-outbox-remove]");
  if (!sendBtn && !removeBtn) return;
  if (readOnlyBlocked()) return;
  const id = (sendBtn || removeBtn).dataset.outboxSend || (sendBtn || removeBtn).dataset.outboxRemove;
  const item = await outboxGet(id).catch(() => null);
  if (!item || item.uid !== currentUser?.uid) { loadEverything().catch(() => {}); return; }
  if (removeBtn) {
    const mayArrive = inflightWrites.has(id);
    if (!confirm(mayArrive
      ? "Remove the copy saved on this phone? It already started sending, so it may still reach your teacher when you're back online."
      : "Remove the copy saved on this phone? It was not sent, so your teacher won't get it.")) return;
    await outboxDelete(id).catch(() => {});
    toast("Saved copy removed.");
    loadEverything().catch(showConnectionError);
    return;
  }
  sendBtn.disabled = true;
  sendBtn.textContent = "Sending...";
  if (item.status === "failed") { item.status = "pending"; item.attempts = 0; await outboxPut(item).catch(() => {}); }
  if (navigator.onLine === false) {
    toast("Still offline. It will send by itself when you're back online.");
    loadEverything().catch(() => {});
    return;
  }
  await flushOutbox();
  loadEverything().catch(() => {});
});

// iPhone Safari (not installed to the Home Screen) deletes a site's saved data
// after 7 days without a visit - warn once per page while work is waiting.
function maybeShowHomeScreenTip() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const installed = window.navigator.standalone === true || window.matchMedia?.("(display-mode: standalone)").matches;
  if (!ios || installed || isLmsApp() || !queuedByAssignment.size || el("home-screen-tip")) return;
  if (sessionStorage.getItem("lms.homeTipDismissed")) return;
  const tip = document.createElement("div");
  tip.id = "home-screen-tip";
  tip.className = "get-app-banner";
  tip.innerHTML = `<span>&#128241; Add this app to your Home Screen (Share &rarr; Add to Home Screen) so your saved work isn't deleted.</span>
    <button type="button" class="secondary" id="home-screen-tip-ok">OK</button>`;
  document.querySelector("main")?.prepend(tip);
  el("home-screen-tip-ok").addEventListener("click", () => {
    sessionStorage.setItem("lms.homeTipDismissed", "1");
    tip.remove();
  });
}

// A ".java" (or plain text) file picker that just fills the code textarea in
// the same form - the file is read as text client-side, never uploaded
// anywhere (no Storage), same as the pasted-in case.
function wireCodeFileInput(input) {
  input.addEventListener("change", () => {
    const file = input.files[0];
    if (!file) return;
    const form = input.closest(".submit-form");
    const textarea = form && form.querySelector(".submission-code");
    if (!textarea) return;
    const reader = new FileReader();
    reader.onerror = () => alert("Couldn't read that file.");
    reader.onload = () => {
      textarea.value = String(reader.result || "");
      pendingCodeOutput.delete(input.dataset.assignment); // new file -> old Run output is stale
    };
    reader.readAsText(file);
    input.value = ""; // allow re-picking the same file after edits
  });
}

// The "Run" button for a code assignment: sends the pasted source to the free
// Wandbox runner (js/runner.js) and shows the output. The result is stashed in
// pendingCodeOutput so it saves onto the submission when the student submits.
function wireRunButton(btn) {
  // Edited code makes any earlier Run output stale, so don't save it.
  const codeBox = btn.closest(".submit-form")?.querySelector(".submission-code");
  if (codeBox) codeBox.addEventListener("input", () => pendingCodeOutput.delete(btn.dataset.assignment));
  btn.addEventListener("click", async () => {
    const assignmentId = btn.dataset.assignment;
    const form = btn.closest(".submit-form");
    const textarea = form && form.querySelector(".submission-code");
    const outPane = form && form.querySelector(`[data-output="${assignmentId}"]`);
    if (!textarea || !outPane) return;
    const lang = btn.dataset.lang || "java";
    if (CODE_LANGS[lang].mode === "preview") {
      mountPreview(form.querySelector(`[data-preview="${assignmentId}"]`), textarea.value);
      return;
    }
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Running...";
    outPane.classList.remove("hidden");
    outPane.textContent = "Running your code...";
    try {
      const stdin = form.querySelector(".submission-stdin")?.value || "";
      const { output } = await runCode(lang, textarea.value, stdin ? stdin.replace(/\s*$/, "\n") : "");
      outPane.textContent = output;
      pendingCodeOutput.set(assignmentId, output);
    } catch (err) {
      outPane.textContent = "Couldn't run your code: " + err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });
}

// ---------- Assignments / Quizzes tabs ----------
function isQuizAssignment(a) {
  return a.type !== "material" && a.allowedFileTypes === "quiz";
}
function updateQuizTabCount(n) {
  const badge = el("quiz-tab-count");
  if (!badge) return;
  badge.textContent = n;
  badge.classList.toggle("hidden", !n);
}
function setStudentTab(tab) {
  const quizzes = tab === "quizzes";
  el("quizzes-panel").classList.toggle("hidden", !quizzes);
  el("assignments-panel").classList.toggle("hidden", quizzes);
  el("tab-quizzes").setAttribute("aria-selected", String(quizzes));
  el("tab-assignments").setAttribute("aria-selected", String(!quizzes));
  try { localStorage.setItem("studentTab", quizzes ? "quizzes" : "assignments"); } catch { /* storage blocked */ }
  syncScreenshotBlock();
}
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-student-tab]");
  if (t) setStudentTab(t.dataset.studentTab);
});
try { if (localStorage.getItem("studentTab") === "quizzes") setStudentTab("quizzes"); } catch { /* storage blocked */ }

// ---------- Quiz taking (Quiz assignments) ----------
// Anti-cheat here is DETERRENCE, not a lock - no web page can stop a
// screenshot or a second phone's camera. What it does:
//  - one item per screen, no Back, per-item timer + overall deadline anchored
//    to the server's quizAttempts.startedAt (one start per student);
//  - item order AND choice order shuffled per student (seeded, stable on
//    refresh), so a shared screenshot doesn't match a classmate's screen;
//  - text can't be selected/copied/right-clicked, paste into answers is
//    blocked, printing hides the quiz;
//  - leaving the screen (switching to ChatGPT, another tab/app) is counted
//    and shown to the teacher, and the question blurs while focus is away;
//  - a faint watermark with the student's name/email over the quiz, plus a
//    drifting name + live-clock badge, so a leaked screenshot shows who took
//    it and exactly when (iPhone screenshots can't be detected at all);
//  - question bank: with quiz.drawCount each student gets a different random
//    subset (servedQuestions), so one screenshot only covers part of it.
// Scoring happens on the teacher's side against quizKeys (never readable
// here), so nothing in this file knows the correct answers.

function renderQuizIntro(assignmentId, a) {
  if (quizNeedsApp(a)) return renderGetAppGate();
  const total = a.quiz?.questions?.length || 0;
  const n = a.quiz?.drawCount && a.quiz.drawCount < total ? a.quiz.drawCount : total;
  const secs = a.quiz?.secondsPerItem || 60;
  return `
    <div class="quiz-intro">
      <p><strong>&#128221; Quiz · ${n} items · about ${Math.ceil((n * secs) / 60)} minutes</strong></p>
      <ul class="quiz-rules">
        <li>One question at a time. <strong>You can't go back.</strong></li>
        <li>You have <strong>${secs} seconds</strong> for each item.</li>
        <li>Leaving this screen (opening another app or tab) is <strong>recorded and shown to your teacher</strong>.</li>
        <li>${quizFullscreenSupported() ? "The quiz runs in <strong>full screen</strong>. Leaving full screen, switching apps, or pressing the screenshot key" : "Switching apps or pressing the screenshot key"} counts as a <strong>breach</strong> - <strong>${QUIZ_BREACH_LIMIT} breaches submits your quiz automatically</strong>.</li>
        <li>You can take it <strong>only once</strong>. Make sure your internet is stable first.</li>
      </ul>
      <button type="button" class="quiz-start-btn" data-start-quiz="${assignmentId}">Start quiz</button>
    </div>`;
}

// Element full screen: Android Chrome / desktop yes, iPhone Safari no (there
// the quiz runs as before and only app-switching counts as a breach).
function quizFullscreenSupported() {
  // The Android app is already full screen (and blocks screenshots) - no gate.
  if (isLmsApp()) return false;
  return !!(document.fullscreenEnabled && document.documentElement.requestFullscreen);
}

// Teacher ticked "Android students must use the app" (quiz.requireApp) and
// this is an Android phone's normal browser - send them to the app instead.
// Client-side check (deterrence, like the rest of the quiz anti-cheat).
function quizNeedsApp(a) {
  return !!a.quiz?.requireApp && isAndroid() && !isLmsApp();
}

function renderGetAppGate(noun = "quiz") {
  return `
    <div class="quiz-intro">
      <p><strong>&#128241; This ${noun} must be opened in the Class Submissions app.</strong></p>
      <p class="muted">The app blocks screenshots. Install it once, sign in with the same Gmail, then open this ${noun} there.</p>
      <a class="button" href="${APP_APK_URL}">&#11015; Download the app</a>
      ${APK_INSTALL_STEPS_HTML}
      <p class="muted">Then open this ${noun} in the app.</p>
    </div>`;
}

const QUIZ_STORE_PREFIX = "quizState:";
function quizStoreKey(assignmentId) { return `${QUIZ_STORE_PREFIX}${assignmentId}:${currentUser.uid}`; }
function loadQuizState(assignmentId) {
  try { return JSON.parse(localStorage.getItem(quizStoreKey(assignmentId)) || "null"); } catch { return null; }
}
function saveQuizState(assignmentId, st) {
  try { localStorage.setItem(quizStoreKey(assignmentId), JSON.stringify(st)); } catch { /* private mode - resume just won't remember answers */ }
}
function clearQuizState(assignmentId) {
  try { localStorage.removeItem(quizStoreKey(assignmentId)); } catch { /* ignore */ }
}

document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-start-quiz]");
  if (!btn) return;
  if (readOnlyBlocked()) return;
  const assignmentId = btn.dataset.startQuiz;
  const a = assignmentsById.get(assignmentId);
  if (!a || !a.quiz?.questions?.length) { alert("This quiz has no questions yet - tell your teacher."); return; }
  if (quizNeedsApp(a)) { alert("This quiz must be taken in the Class Submissions app."); return; }
  if (isPastDue(a)) { alert("Deadline passed - this quiz is closed."); loadEverything(); return; }
  btn.disabled = true;
  const original = btn.textContent;
  btn.textContent = "Starting...";
  try {
    const attemptRef = doc(db, "quizAttempts", `${assignmentId}_${currentUser.uid}`);
    let snap = await getDoc(attemptRef);
    const resuming = snap.exists();
    if (!resuming) {
      if (!confirm("Start the quiz now? The timer starts right away and you can only take it once.")) {
        btn.disabled = false; btn.textContent = original; return;
      }
      const before = Date.now();
      await setDoc(attemptRef, {
        assignmentId,
        studentUID: currentUser.uid,
        studentName: currentUser.displayName || currentUser.email,
        ownerEmail: a.ownerEmail || ADMIN_EMAIL,
        startedAt: serverTimestamp(),
      });
      snap = await getDoc(attemptRef);
      // Rough server-vs-phone clock offset, so a wrong phone clock doesn't
      // eat (or add) quiz time.
      const startedAt = snap.data().startedAt.toMillis();
      saveQuizState(assignmentId, { ...(loadQuizState(assignmentId) || {}), skew: startedAt - Math.round((before + Date.now()) / 2) });
    }
    runQuiz(assignmentId, a, snap.data().startedAt.toMillis(), resuming);
  } catch (err) {
    console.error(err);
    alert("Couldn't start the quiz: " + friendlyError(err));
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
});

// Quiz answers are final, so unlike createSubmission() there is never an
// update fallback: if the create is refused because a doc already exists, the
// quiz was already handed in (stale page / second device) - report that as done.
async function createQuizSubmission(assignmentId, payload) {
  try {
    await setDoc(doc(db, "submissions", submissionDocId(assignmentId)), payload);
  } catch (err) {
    if (err?.code !== "permission-denied") throw err;
    let existing = null;
    try { existing = await getDoc(doc(db, "submissions", submissionDocId(assignmentId))); } catch { throw err; }
    if (!existing.exists()) throw err;
    dirtySubSections.add(assignmentsById.get(assignmentId)?.sectionId || "*");
    // Already submitted elsewhere: treat as success so answers are not re-sent.
  }
}

function runQuiz(assignmentId, a, startedAtMs, resuming) {
  const seed = currentUser.uid + assignmentId;
  const questions = servedQuestions(a.quiz.questions, a.quiz.drawCount, seed);
  const secsPerItem = a.quiz.secondsPerItem || 60;
  const deadline = quizDeadlineMs(startedAtMs, questions.length, secsPerItem);
  const saved = loadQuizState(assignmentId) || {};
  const st = {
    idx: saved.idx || 0,
    answers: saved.answers || {},
    leftCount: saved.leftCount || 0,
    leftEvents: saved.leftEvents || [],
    screenshotKeys: saved.screenshotKeys || 0,
    pasteBlocked: saved.pasteBlocked || 0,
    breaches: saved.breaches || 0,
    breachEvents: saved.breachEvents || [],
    fullscreenExits: saved.fullscreenExits || 0,
    splitScreen: saved.splitScreen || 0,
    secondScreen: saved.secondScreen || false,
    resumes: (saved.resumes || 0) + (resuming ? 1 : 0),
    itemStartedAt: saved.itemStartedAt || null,
    skew: saved.skew || 0,
  };
  const now = () => Date.now() + st.skew;
  const persist = () => saveQuizState(assignmentId, st);
  persist();

  const who = esc(currentUser.displayName || "") + " · " + esc(currentUser.email || "");
  const overlay = document.createElement("div");
  overlay.className = "quiz-overlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.innerHTML = `
    <div class="quiz-watermark" aria-hidden="true">${Array.from({ length: 40 }, () => `<span>${who}</span>`).join("")}</div>
    <div class="quiz-mover" aria-hidden="true"><span>${who}</span> · <span class="quiz-mover-time"></span></div>
    <div class="quiz-panel">
      <div class="quiz-top">
        <span class="quiz-title">${esc(a.title)}</span>
        <span class="quiz-clock" aria-live="off"></span>
      </div>
      <div class="quiz-progress-text"></div>
      <div class="quiz-bar"><div class="quiz-bar-fill"></div></div>
      <div class="quiz-body"></div>
      <p class="quiz-warn hidden" role="alert"></p>
      <button type="button" class="quiz-next"></button>
    </div>
    <div class="quiz-fs-gate hidden">
      <p><strong>The quiz runs in full screen.</strong></p>
      <p class="muted">Leaving full screen counts as a breach. ${QUIZ_BREACH_LIMIT} breaches submits your quiz automatically.</p>
      <p class="quiz-fs-msg status-pending"></p>
      <button type="button" class="quiz-fs-btn">Continue in full screen</button>
    </div>
    <div class="quiz-split-gate hidden" role="alert">
      <p><strong>Close split screen or the pop-up window.</strong></p>
      <p class="muted">The quiz is hidden until it fills the whole screen. Your timer keeps running. Your teacher will see this.</p>
    </div>`;
  document.body.appendChild(overlay);
  document.body.classList.add("quiz-open");

  const body = overlay.querySelector(".quiz-body");
  const nextBtn = overlay.querySelector(".quiz-next");
  const clock = overlay.querySelector(".quiz-clock");
  const barFill = overlay.querySelector(".quiz-bar-fill");
  const warn = overlay.querySelector(".quiz-warn");
  let finished = false;
  let tick = null;
  setScreenshotBlock(true); // Android app only: screenshots come out black

  // Drifting name + live clock badge: lands in every screenshot, wherever on
  // the screen it is, with the exact time it was taken.
  const mover = overlay.querySelector(".quiz-mover");
  const moverTime = overlay.querySelector(".quiz-mover-time");
  const moveBadge = () => {
    const maxX = Math.max(0, window.innerWidth - mover.offsetWidth - 8);
    const maxY = Math.max(0, window.innerHeight - mover.offsetHeight - 8);
    mover.style.transform = `translate(${Math.round(Math.random() * maxX)}px, ${Math.round(Math.random() * maxY)}px)`;
  };
  const updateMoverTime = () => {
    moverTime.textContent = new Date(now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  };
  updateMoverTime();
  moveBadge();
  const moverTimer = setInterval(moveBadge, 3000);
  const moverClock = setInterval(updateMoverTime, 1000);

  // --- anti-copy ---
  const block = (ev) => ev.preventDefault();
  ["copy", "cut", "contextmenu", "dragstart"].forEach((t) => overlay.addEventListener(t, block));
  overlay.addEventListener("selectstart", (ev) => { if (!ev.target.closest?.("input")) ev.preventDefault(); });
  overlay.addEventListener("paste", (ev) => {
    ev.preventDefault();
    st.pasteBlocked++;
    persist();
    showWarn("Pasting is turned off during the quiz. Type your own answer.");
  });
  const onKeyUp = (ev) => {
    if (ev.key === "PrintScreen") {
      st.screenshotKeys++;
      persist();
      try { navigator.clipboard?.writeText(""); } catch { /* ignore */ }
      showWarn("Screenshots are recorded and shown to your teacher.");
      recordBreach("screenshot-key");
    }
  };
  const onKeyDown = (ev) => {
    const k = (ev.key || "").toLowerCase();
    if ((ev.ctrlKey || ev.metaKey) && ["c", "x", "a", "p", "s", "u"].includes(k) && !ev.target.closest?.("input")) ev.preventDefault();
  };
  document.addEventListener("keyup", onKeyUp);
  document.addEventListener("keydown", onKeyDown);

  // --- leaving the screen ---
  let lastLeft = 0;
  const recordLeave = () => {
    if (finished) return;
    const t = now();
    if (t - lastLeft < 1500) return; // blur + visibilitychange fire together
    lastLeft = t;
    st.leftCount++;
    st.leftEvents.push(Math.round((t - startedAtMs) / 1000));
    if (st.leftEvents.length > 50) st.leftEvents.shift();
    persist();
    recordBreach("left");
  };

  // --- breaches (full screen exit / leaving / screenshot key) ---
  // One event per real action: exiting full screen also fires blur and
  // visibilitychange, so breaches share a 1.5s dedupe window.
  let lastBreach = 0;
  function recordBreach(kind) {
    if (finished || submitting) return;
    const t = now();
    if (t - lastBreach < 1500) return;
    lastBreach = t;
    st.breaches++;
    st.breachEvents.push({ kind, t: Math.round((t - startedAtMs) / 1000) });
    if (st.breachEvents.length > 50) st.breachEvents.shift();
    persist();
    overlay.classList.remove("quiz-breach-flash");
    void overlay.offsetWidth; // restart the animation
    overlay.classList.add("quiz-breach-flash");
    setTimeout(() => overlay.classList.remove("quiz-breach-flash"), 1000);
    if (st.breaches >= QUIZ_BREACH_LIMIT) {
      showWarn(`Breach ${st.breaches} of ${QUIZ_BREACH_LIMIT} - your quiz is being submitted.`);
      submit(false, true);
      return;
    }
    showWarn(`Breach ${st.breaches} of ${QUIZ_BREACH_LIMIT} - leaving full screen, switching apps or screenshots are recorded. At ${QUIZ_BREACH_LIMIT} your quiz submits automatically.`);
  }

  // --- full screen gate ---
  // Entered from a tap on the gate button (a fresh user gesture - the Start
  // tap is spent on its confirm() and Firestore awaits). Not supported on
  // iPhone Safari, where the gate never shows.
  const fsSupported = quizFullscreenSupported();
  const gate = overlay.querySelector(".quiz-fs-gate");
  let fsEntered = false;
  const showGate = () => { if (fsSupported && !finished) gate.classList.remove("hidden"); };
  gate.querySelector(".quiz-fs-btn").addEventListener("click", () => {
    document.documentElement.requestFullscreen().catch(() => {
      // Refused (rare) - don't trap the student behind the gate.
      gate.classList.add("hidden");
    });
  });
  const onFsChange = () => {
    if (document.fullscreenElement) {
      fsEntered = true;
      gate.classList.add("hidden");
    } else if (fsEntered && !finished) {
      st.fullscreenExits++;
      persist();
      recordBreach("exit-fullscreen");
      showGate();
    }
  };
  document.addEventListener("fullscreenchange", onFsChange);
  if (!document.fullscreenElement) showGate();
  const onVisibility = () => {
    if (document.visibilityState === "hidden") recordLeave();
    else if (!finished && st.leftCount > 0) showWarn(`You left the quiz screen (${st.leftCount}×). Your teacher will see this.`);
  };
  const onBlur = () => { overlay.classList.add("quiz-blurred"); recordLeave(); };
  const onFocus = () => {
    overlay.classList.remove("quiz-blurred");
    if (!finished && st.leftCount > 0) showWarn(`You left the quiz screen (${st.leftCount}×). Your teacher will see this.`);
  };
  const onBeforeUnload = (ev) => { if (!finished) { ev.preventDefault(); ev.returnValue = ""; } };

  // --- split screen / pop-up window (phones and tablets) ---
  // A student can read notes or AI in the other half without ever tapping it,
  // so no blur fires. While the window is clearly smaller than the screen
  // (js/quiz.js isSplitWindow) the question is covered - no breach, since a
  // false positive must not auto-submit.
  const splitGate = overlay.querySelector(".quiz-split-gate");
  const touch = !!window.matchMedia?.("(pointer: coarse)").matches;
  let splitShown = false;
  const checkSplit = () => {
    if (finished) return;
    const split = isSplitWindow({
      touch,
      typing: document.activeElement?.tagName === "INPUT",
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      screenWidth: screen.width,
      screenHeight: screen.height,
    });
    if (split && !splitShown) {
      st.splitScreen++;
      persist();
    }
    splitShown = split;
    splitGate.classList.toggle("hidden", !split);
  };
  checkSplit();
  window.addEventListener("resize", checkSplit);
  window.addEventListener("orientationchange", checkSplit);

  // --- second monitor (laptop/desktop) ---
  // Notes on another display never blur the full-screen quiz. Can't be
  // blocked, so it's a teacher flag + warning, not a breach (a docked laptop
  // or projector would be a false positive).
  const checkSecondScreen = () => {
    if (finished || !hasSecondScreen(window.screen)) return;
    if (!st.secondScreen) {
      st.secondScreen = true;
      persist();
    }
    showWarn("A second screen is connected - your teacher will see this.");
  };
  checkSecondScreen();
  window.screen?.addEventListener?.("change", checkSecondScreen);

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("blur", onBlur);
  window.addEventListener("focus", onFocus);
  window.addEventListener("beforeunload", onBeforeUnload);

  function showWarn(msg) {
    warn.textContent = "⚠ " + msg;
    warn.classList.remove("hidden");
    // The full-screen gate covers the panel - repeat the warning there.
    overlay.querySelector(".quiz-fs-msg").textContent = warn.textContent;
  }

  function cleanup() {
    finished = true;
    clearInterval(tick);
    clearInterval(moverTimer);
    clearInterval(moverClock);
    document.removeEventListener("keyup", onKeyUp);
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("beforeunload", onBeforeUnload);
    window.removeEventListener("resize", checkSplit);
    window.removeEventListener("orientationchange", checkSplit);
    window.screen?.removeEventListener?.("change", checkSecondScreen);
    document.removeEventListener("fullscreenchange", onFsChange);
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    overlay.remove();
    document.body.classList.remove("quiz-open");
    syncScreenshotBlock(); // off again unless a module card is still open
  }

  function currentAnswer(q) {
    if (q.type === "id") {
      const v = body.querySelector(".quiz-id-input")?.value.trim();
      return v ? v : undefined;
    }
    return st.answers[q.id];
  }

  function renderItem() {
    const q = questions[st.idx];
    if (!st.itemStartedAt) { st.itemStartedAt = now(); persist(); }
    overlay.querySelector(".quiz-progress-text").textContent = `Item ${st.idx + 1} of ${questions.length}`;
    let answerHtml = "";
    if (q.type === "mc") {
      // Choice order shuffled per student per item; the saved answer is the
      // ORIGINAL index so the teacher's key never depends on display order.
      const order = seededShuffle([0, 1, 2, 3].slice(0, (q.choices || []).length), seed + q.id);
      answerHtml = order.map((orig, pos) => `
        <button type="button" class="quiz-choice" data-val="${orig}" aria-pressed="${st.answers[q.id] === orig}">
          <span class="quiz-letter">${"ABCD"[pos]}</span><span>${esc(q.choices[orig])}</span></button>`).join("");
    } else if (q.type === "tf") {
      answerHtml = `<div class="quiz-tf">
        <button type="button" class="quiz-choice" data-val="true" aria-pressed="${st.answers[q.id] === true}">True</button>
        <button type="button" class="quiz-choice" data-val="false" aria-pressed="${st.answers[q.id] === false}">False</button></div>`;
    } else {
      answerHtml = `<input class="quiz-id-input" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"
        placeholder="Type your answer" value="${esc(st.answers[q.id] || "")}" />`;
    }
    body.innerHTML = `<div class="quiz-q">${esc(q.prompt)}</div><div class="quiz-answers-area">${answerHtml}</div>`;
    body.querySelectorAll(".quiz-choice").forEach((c) => c.addEventListener("click", () => {
      const v = c.dataset.val;
      st.answers[q.id] = v === "true" ? true : v === "false" ? false : Number(v);
      persist();
      body.querySelectorAll(".quiz-choice").forEach((o) => o.setAttribute("aria-pressed", String(o === c)));
      updateNext();
    }));
    const input = body.querySelector(".quiz-id-input");
    if (input) {
      input.addEventListener("input", () => { st.answers[q.id] = input.value; persist(); updateNext(); });
      input.addEventListener("drop", block);
      input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); goNext(); } });
      input.focus();
    }
    updateNext();
    updateClock();
  }

  function updateNext() {
    const q = questions[st.idx];
    const last = st.idx === questions.length - 1;
    const has = currentAnswer(q) !== undefined;
    nextBtn.textContent = last ? (has ? "Submit quiz" : "Skip & submit") : (has ? "Next →" : "Skip →");
    nextBtn.classList.toggle("secondary", !has);
  }

  function goNext(fromTimer = false) {
    if (finished) return;
    const q = questions[st.idx];
    if (!fromTimer && currentAnswer(q) === undefined
      && !confirm("Skip this item? You can't come back to it.")) return;
    const ans = currentAnswer(q);
    if (ans === undefined) delete st.answers[q.id]; else st.answers[q.id] = ans;
    if (st.idx >= questions.length - 1) { submit(false); return; }
    st.idx++;
    st.itemStartedAt = null;
    persist();
    warn.classList.add("hidden");
    renderItem();
  }
  let retry = null; // set when a submit failed; the button then retries it
  nextBtn.addEventListener("click", () => (retry ? retry() : goNext(false)));

  function updateClock() {
    if (finished) return;
    const t = now();
    if (t >= deadline) { submit(true); return; }
    const itemLeft = Math.max(0, Math.ceil((st.itemStartedAt + secsPerItem * 1000 - t) / 1000));
    const left = Math.min(itemLeft, Math.ceil((deadline - t) / 1000));
    clock.textContent = `⏱ ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    clock.classList.toggle("quiz-clock-low", left <= 10);
    barFill.style.width = `${Math.max(0, Math.min(100, (left / secsPerItem) * 100))}%`;
    if (itemLeft <= 0) goNext(true);
  }

  let submitting = false;
  async function submit(timedOut, byBreach = false) {
    if (submitting) return;
    submitting = true;
    clearInterval(tick);
    const q = questions[st.idx];
    const ans = q ? currentAnswer(q) : undefined;
    if (q && ans !== undefined) st.answers[q.id] = ans;
    persist();
    body.innerHTML = `<div class="quiz-q">Submitting your answers…</div>`;
    nextBtn.classList.add("hidden");
    // Only keep answers for real question ids (strip anything stale).
    const ids = new Set(questions.map((x) => x.id));
    const quizAnswers = Object.fromEntries(Object.entries(st.answers).filter(([k, v]) => ids.has(k) && v !== "" && v !== undefined));
    try {
      await createQuizSubmission(assignmentId, {
        assignmentId,
        studentUID: currentUser.uid,
        studentName: currentUser.displayName || currentUser.email,
        link: "",
        code: "",
        codeOutput: "",
        photoPages: [],
        quizAnswers,
        // Exactly which items this student was shown (question bank draw),
        // so the teacher scores against them even if the quiz is edited later.
        quizServed: questions.map((x) => x.id),
        quizLog: {
          leftCount: st.leftCount,
          leftEvents: st.leftEvents,
          screenshotKeys: st.screenshotKeys,
          pasteBlocked: st.pasteBlocked,
          resumes: st.resumes,
          timedOut: !!timedOut,
          breaches: st.breaches,
          breachEvents: st.breachEvents,
          fullscreenExits: st.fullscreenExits,
          splitScreen: st.splitScreen,
          secondScreen: st.secondScreen,
          breachSubmitted: !!byBreach,
          answered: Object.keys(quizAnswers).length,
        },
        quizSubmittedAt: serverTimestamp(),
        status: "pending",
        submittedAt: Date.now(),
        ownerEmail: a.ownerEmail || ADMIN_EMAIL,
      });
      await afterOwnSubmissionWrite(assignmentId);
      clearQuizState(assignmentId);
      cleanup();
      alert((timedOut ? "Time's up! " : byBreach ? `${QUIZ_BREACH_LIMIT} breaches - your quiz was submitted automatically. ` : "") + "Quiz submitted. Your score will show here once your teacher checks it.");
      loadEverything();
    } catch (err) {
      console.error(err);
      // Keep the answers (they're still in localStorage) and let them retry.
      submitting = false;
      body.innerHTML = `<div class="quiz-q">Couldn't submit - check your internet connection.</div>
        <p class="muted">Your answers are saved on this device. Tap Try again.</p>`;
      nextBtn.textContent = "Try again";
      nextBtn.classList.remove("hidden", "secondary");
      retry = () => submit(timedOut, byBreach);
    }
  }

  if (now() >= deadline) { submit(true); return; }
  renderItem();
  tick = setInterval(updateClock, 250);
}

function attachSubmitHandlers() {
  document.querySelectorAll(".submission-photo").forEach(wirePhotoInput);
  document.querySelectorAll(".submission-code-file").forEach(wireCodeFileInput);
  document.querySelectorAll(".submission-run").forEach(wireRunButton);
  document.querySelectorAll(".submit-form").forEach(wireSubmitForm);
}

el("sign-out").addEventListener("click", signOutUser);

// ---------- stale-page guard ----------
// A long-lived tab / home-screen PWA can keep running JS from before a deploy and
// then fail against newer firestore.rules. scripts/bump-version.mjs writes
// version.json ({ "v": N }) and rewrites APP_VERSION below to the same N; on load
// and whenever the tab becomes visible we compare. If newer we reload - but NEVER
// while the student has unsaved photos, typed code/link, or a quiz on screen
// (then a toast asks them to refresh after submitting). A sessionStorage marker
// stops a reload loop if a cached shell keeps serving the old version.
const APP_VERSION = 9;
let versionToastShown = false;

function hasTypedWork() {
  return [...document.querySelectorAll(".submit-form .submission-link, .submit-form .submission-code")]
    .some((f) => f.value !== f.defaultValue);
}

async function checkForNewVersion() {
  if (viewCtx) return;
  try {
    const r = await fetch(`version.json?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return;
    const { v } = await r.json();
    if (!isNewerVersion(APP_VERSION, v)) return;
    const pendingPhotoCount = [...pendingPhotos.values()].reduce((n, arr) => n + arr.length, 0);
    const ok = safeToReload({ pendingPhotoCount, hasTypedWork: hasTypedWork(), quizActive: !!document.querySelector(".quiz-overlay") });
    let alreadyTried = false;
    try { alreadyTried = sessionStorage.getItem("lms.reloadedForVersion") === String(v); } catch { /* ignore */ }
    if (ok && !alreadyTried) {
      try { sessionStorage.setItem("lms.reloadedForVersion", String(v)); } catch { /* ignore */ }
      location.reload();
    } else if (!versionToastShown) {
      versionToastShown = true;
      toast("A new version is available - refresh this page after you submit.", 9000);
    }
  } catch { /* offline or no version.json - skip */ }
}
checkForNewVersion();
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkForNewVersion(); });

// "Get the app" banner: Android browsers only (wantsApk), until dismissed on
// this phone. localStorage is best-effort - without it the banner just shows.
const GET_APP_DISMISSED_KEY = "lms.getAppDismissed";
function initGetAppBanner() {
  const banner = el("get-app-banner");
  if (!banner || !wantsApk()) return;
  try { if (localStorage.getItem(GET_APP_DISMISSED_KEY)) return; } catch { /* storage blocked */ }
  const dl = el("get-app-download");
  dl.href = APP_APK_URL;
  dl.addEventListener("click", (e) => {
    e.preventDefault();
    startApkDownload(APP_APK_URL, APK_INSTALL_STEPS_HTML, banner);
  });
  el("get-app-dismiss").addEventListener("click", () => {
    banner.classList.add("hidden");
    banner.nextElementSibling?.classList.contains("apk-steps") && banner.nextElementSibling.remove();
    try { localStorage.setItem(GET_APP_DISMISSED_KEY, "1"); } catch { /* storage blocked */ }
  });
  banner.classList.remove("hidden");
}
initGetAppBanner();

// In-app refresh: this page has no real-time listeners (see CLAUDE.md), so a
// student who's just been approved, or whose grade was just published, would
// otherwise have to reload the whole page. This re-runs the same data load
// instead - cheaper than a full reload, and it works while signed in.
// Refresh = fresh: drop the 10-min page cache so the section docs (and their
// assignmentsVersion markers) are re-read - otherwise a quiz the teacher just
// posted stays hidden until that cache expires, Refresh or not. Also what the
// live listener (watchSections) calls when new work arrives.
async function refreshFresh() {
  const btn = el("refresh-data");
  const original = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = "&#8635; Refreshing...";
  el("new-work-notice")?.remove();
  pageCache = null;
  refreshing = true;
  try {
    await loadEverything();
  } catch (err) {
    showConnectionError(err);
  } finally {
    refreshing = false;
    btn.disabled = false;
    btn.innerHTML = original;
  }
}
el("refresh-data").addEventListener("click", refreshFresh);

// Live updates: listen to the student's own (visible) class docs. The
// teacher's touchSection() bumps assignmentsVersion on every assignment/quiz
// add, edit or delete, so a change there means new work. Costs 1 read per
// class when the listener starts + 1 per change per open page (Spark-safe).
// Phones pause it in the background and catch up when the page is shown.
// If it's safe the list refreshes itself; if the student is mid-typing or in
// a quiz, a "New work" notice shows instead so nothing they typed is wiped.
let renderedVersions = new Map();
let liveKey = "";
let liveUnsubs = [];
let refreshing = false;

function watchSections(sectionIds) {
  const ids = [...new Set(sectionIds.filter(Boolean))].sort();
  const key = viewCtx ? "" : ids.join(",");
  if (key === liveKey) return;
  liveUnsubs.forEach((u) => u());
  liveUnsubs = [];
  liveKey = key;
  if (!key) return;
  // One doc listener per class: firestore.rules lets a student get a section
  // by id but not list sections, so an 'in' query would be refused.
  for (const id of ids) {
    liveUnsubs.push(onSnapshot(
      doc(db, "sections", id),
      (snap) => {
        if (snap.exists() && renderedVersions.has(id)
          && (snap.data().assignmentsVersion ?? null) !== renderedVersions.get(id)) onNewWork();
      },
      (err) => console.warn("live class updates stopped:", err?.code || err)
    ));
  }
}

// True when re-rendering the list could throw away something the student is
// doing: a quiz, a focused field, typed text/code, a picked file or photos.
function studentIsBusy() {
  if (document.body.classList.contains("quiz-open")) return true;
  const active = document.activeElement;
  if (active && active.matches?.("input, textarea, select") && active.closest("main")) return true;
  if ([...pendingPhotos.values()].some((p) => p && p.length)) return true;
  // A box counts only if the student changed it: a code box pre-filled with
  // starter code (value === defaultValue) is not "typing".
  return [...(el("assignments-list")?.querySelectorAll("input, textarea") || [])].some((f) =>
    f.type === "file" ? f.files?.length : (f.type !== "checkbox" && f.type !== "radio" && f.type !== "hidden"
      && f.value.trim() && f.value !== f.defaultValue));
}

function showNewWorkNotice() {
  if (el("new-work-notice")) return;
  const notice = document.createElement("div");
  notice.id = "new-work-notice";
  notice.className = "get-app-banner";
  notice.setAttribute("role", "status");
  notice.innerHTML = `<span>&#128276; <strong>New work from your teacher.</strong></span>
    <button type="button" id="new-work-show">Show it</button>`;
  document.querySelector("main")?.prepend(notice);
  el("new-work-show").addEventListener("click", refreshFresh);
}

function onNewWork() {
  if (refreshing) return;
  if (studentIsBusy()) { showNewWorkNotice(); return; }
  // Keep the open assignment open across the re-render.
  const openId = el("assignments-list")?.querySelector(".card.is-open")?.dataset.assignmentId;
  refreshFresh().then(() => { if (openId) openAssignment(openId); });
}

wireOpenInChromeButtons(el("assignments-list"));

// ---------- init ----------
// Turn a failed initial load (most importantly a Firestore free-tier quota
// hit, which returns code "resource-exhausted") into a plain message instead
// of a silent blank page that reads as "I lost my work". Reassures rather than
// alarms - the data is untouched, the read just couldn't complete right now.
function showConnectionError(err) {
  const code = err && err.code;
  const friendly = code === "resource-exhausted"
    ? "The system is very busy right now. Please try again in a few minutes — your work is safe."
    : code === "unavailable"
    ? "Can't reach the server. Check your internet connection, then refresh this page."
    : (err && /Taking too long/.test(err.message || ""))
    ? "Loading is taking too long. Check your connection, then tap Try again."
    : "Something went wrong loading your classes. Please refresh this page and try again.";
  let banner = document.getElementById("conn-error");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "conn-error";
    banner.className = "card";
    banner.style.cssText = "background:#fee2e2; border-color:#b91c1c; color:#7f1d1d;";
    const host = document.querySelector("main") || document.body;
    host.insertBefore(banner, host.firstChild);
  }
  banner.textContent = friendly;
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "Try again";
  retry.style.cssText = "display:block; margin-top:0.5rem;";
  retry.addEventListener("click", () => { retry.disabled = true; firstLoad().catch(showConnectionError); });
  banner.appendChild(retry);
  console.error("Initial load failed:", err);
}

// First dashboard load: a stalled read (weak signal) shows the retry card after
// 20s instead of a blank page. A late success removes the card again.
async function firstLoad() {
  await withTimeout(loadEverything(), 20000);
  document.getElementById("conn-error")?.remove();
}

guardPage("student").then(async (user) => {
  if (!user) return;
  currentUser = user;
  syncScreenshotBlock(); // off until a module/quiz opens (FLAG_SECURE outlives page loads)
  // Header account: Google profile photo when available, else a circle with the
  // email initial; real display name beside it, full email on hover.
  const av = el("student-avatar");
  if (user.photoURL) {
    av.innerHTML = `<img src="${user.photoURL}" alt="" referrerpolicy="no-referrer" />`;
    av.classList.add("has-photo");
  } else {
    av.textContent = (user.email[0] || "?").toUpperCase();
  }
  av.title = user.email;
  el("student-email").textContent = user.displayName || user.email;

  // Read-only preview of a specific student (see viewCtx notes up top).
  // Super admin sees the student's whole cross-teacher page; a regular teacher
  // is scoped to their OWN classes via asOwner, so their owner-scoped reads
  // pass firestore.rules. Anyone signed in can open a preview URL, but the
  // rules still only return docs they're actually allowed to read.
  const params = new URLSearchParams(location.search);
  const asUID = params.get("asStudentUID");
  if (asUID) {
    const admin = isSuperAdmin(user.email);
    viewCtx = {
      uid: asUID,
      email: params.get("asStudentEmail") || "",
      name: params.get("asStudentName") || "",
      readOnly: true,
      // null for super admin (unscoped, cross-teacher); the acting teacher's
      // email otherwise, to owner-scope every read below.
      owner: admin ? null : (params.get("asOwner") || user.email),
    };
    document.body.classList.add("view-as-readonly");
    showViewAsBanner();
  }

  try {
    if (viewCtx) {
      // Read-only preview: never consume the real student's invites/join code.
      await firstLoad();
    } else {
      // Invite check and first load start together; reload only when an invite
      // actually created an enrollment. An invite failure must not blank the
      // dashboard, so it is logged and treated as "nothing enrolled".
      const invitesP = applyPendingInvites().catch((err) => { console.error("invite check failed:", err); return false; });
      await firstLoad();
      if (await invitesP) await firstLoad();
      applyPendingJoinCode();
      startOutbox();
    }
  } catch (err) {
    showConnectionError(err);
    if (!viewCtx) startOutbox();
  }
});

// Offline submit: send saved work now and whenever the connection returns or
// the student comes back to the page (iPhones never send in the background).
let outboxStarted = false;
function startOutbox() {
  if (outboxStarted || viewCtx) return;
  outboxStarted = true;
  requestPersistentStorage();
  window.addEventListener("online", async () => {
    // Firestore backs off after failed connects (up to a minute) and keeps
    // answering reads from its cache meanwhile. Restarting its network on the
    // browser's "online" event reconnects at once; queued writes are kept.
    if (offlineMode || queuedByAssignment.size) {
      try { await disableNetwork(db); await enableNetwork(db); } catch (e) { console.warn("Firestore reconnect failed:", e); }
    }
    flushOutbox();
  });
  window.addEventListener("offline", () => {
    if (!offlineMode && queuedByAssignment.size === 0) return;
    toast("You're offline. Work you submit is saved on this phone.");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") flushOutbox();
  });
  flushOutbox();
}
