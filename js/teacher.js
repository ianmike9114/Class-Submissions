import { db, ADMIN_EMAIL, isSuperAdmin } from "./firebase-config.js";
import { normTerm, normYear, displayStudentName, escAttr, matchesNameSearch, parseManualNumber, inviteDocId, photosFreeable, photoSig, singleFlight, isHttpUrl } from "./shared.js?v=5";
import { guardPage, signOutUser } from "./auth.js?v=12";
import {
  collection, addDoc, doc, setDoc, updateDoc, deleteDoc, deleteField, writeBatch, getDoc, getDocs, getCountFromServer, query, where, orderBy, limit, serverTimestamp, increment, runTransaction,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { RETURN_PENALTY, maxAfterReturns, penaltyNote } from "./grading.js?v=2";
import { toast, friendlyError } from "./ui-feedback.js?v=2";
import { getGeminiKey, setGeminiKey, getGroqKey, setGroqKey, runRubricCheck, generateCodeExample, generateQuiz } from "./gemini.js?v=10";
import { extractLessonText } from "./lesson-text.js?v=2";
import {
  QUIZ_MIN_ITEMS, QUIZ_MAX_ITEMS, QUIZ_MAX_BANK, servedQuestions, choiceLengthWarning, countChoiceLengthWarnings, QUIZ_TYPES, QUIZ_GRACE_SECONDS, splitQuiz, joinQuiz, validateQuizItems,
  parseGeneratedQuiz, newItemId, splitAccepted, scoreQuiz, quizTimeLimitSeconds, formatDuration,
  balanceAnswerPositions, answerPatternWarning,
} from "./quiz.js?v=9";
import { mergeSection, rosterEntries, rosterNames, quizCount } from "./private-data.js?v=1";
import { getEmailConfig, saveEmailConfig, notifySection } from "./notify.js";
import { toEmbedUrl, toPrintUrl, openInChromeButton, wireOpenInChromeButtons, extractFirstEmbeddableUrl, embedBlockFor } from "./embed.js?v=9";
import { loadWorkbook, readExamScores, pickBestSheet } from "./class-record.js?v=2";
import { runCode } from "./runner.js?v=1";
import { loadBank, weeksOf, toAssignmentFields } from "./activity-bank.js?v=1";
import { sortTopics, applyTopicOp, byFirstPost, parseTopic } from "./topic-order.js?v=2";
import { CODE_LANGS, langOf } from "./code-langs.js?v=1";
import { mountPreview } from "./webpreview.js?v=1";
import { setScreenshotBlock } from "./app-bridge.js?v=4";
import { codeBlockHtml, highlightWithin } from "./highlight.js?v=1";
import { ttlForKey, STRUCTURE_KEYS, MISSING_TTL_MS, subjectShown, patchedDoc, approvedHeadcount } from "./teacher-reads.js?v=3";

// AI rubric-check is hidden (not deleted) - per-call Gemini cost isn't
// worth it right now. Flip this back to true to restore the Run AI Check
// button and the "AI drafted" filter option (the Settings gear itself
// stays visible regardless - the EmailJS notify config lives there too
// now). Note: runAiCheck() below still expects
// assignment.rubric (per-criterion), which assignments no longer have
// since grading switched to a single total-points score - re-enabling
// would need a small adapter first.
const AI_CHECK_ENABLED = false;

// The teacher Code Examples generator (js/gemini.js's generateCodeExample) -
// separate from the hidden AI rubric-check above. When on, it needs the
// Gemini key box shown/saved in Settings, so the key section is revealed when
// EITHER feature is enabled.
const CODE_GEN_ENABLED = true;
const GEMINI_KEY_NEEDED = AI_CHECK_ENABLED || CODE_GEN_ENABLED;

const state = { subjectId: null, sectionId: null, assignmentId: null, subjectName: null, subjectOwnerName: null, viewAsEmail: null, topics: [], autoOrder: false };
let currentUser = null;

// xlsx/qrcodejs/jszip used to be eager <script> tags in teacher.html,
// blocking every page load with ~950KB+ of code most teachers never touch
// that session (roster upload, QR expand, ZIP download are each one-off
// actions). Loaded on demand instead, cached per URL so a second use
// doesn't re-fetch/re-inject.
const scriptLoadPromises = new Map();
function loadScriptOnce(src) {
  if (!scriptLoadPromises.has(src)) {
    scriptLoadPromises.set(src, new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.onload = resolve;
      script.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(script);
    }));
  }
  return scriptLoadPromises.get(src);
}
const XLSX_CDN_URL = "https://cdn.sheetjs.com/xlsx-latest/package/dist/xlsx.full.min.js";
const QRCODEJS_CDN_URL = "https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js";
const JSZIP_CDN_URL = "https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js";

// Legacy (pre-multi-teacher) docs have no ownerEmail field at all - a plain
// where("ownerEmail","==",...) filter would silently exclude them forever,
// "losing" all of the admin's own pre-existing data the moment this ships,
// with no backfill run yet. The super admin's firestore.rules already grant
// unconditional list access (isSuperAdmin() doesn't depend on resource.data),
// so when viewing as themselves, query unfiltered and narrow to "mine or
// legacy" client-side instead - mirrors firestore.rules' isLegacyUnowned().
// Any other (granted) teacher never has legacy data, so always gets a
// strict server-side filter.
function ownedByViewAs(data) {
  return data.ownerEmail === state.viewAsEmail || (!("ownerEmail" in data) && state.viewAsEmail === ADMIN_EMAIL);
}
function ownerScopedQuery(collectionName, ...wheres) {
  return state.viewAsEmail === ADMIN_EMAIL
    ? query(collection(db, collectionName), ...wheres)
    : query(collection(db, collectionName), where("ownerEmail", "==", state.viewAsEmail), ...wheres);
}

// Short-lived read coalescing. A teacher landing fires getNotifications()
// immediately followed by loadSubjects() (which calls getPendingCounts() +
// getLeaveRequestCounts()); those independently re-scan the same owner-scoped
// collections (sections 3x, assignments/pending-submissions/leave-enrollments
// 2x each on one page load). Firestore bills per doc returned, so those
// duplicate whole-account scans multiplied the reads for a single load. This
// memoizes identical owner-scoped fetches for a brief window so the siblings in
// one burst share one query instead of repeating it. The cache is cleared at
// the start of every refreshNotifications() - which runs after every mutation -
// so a badge never reflects data older than the last refresh; the TTL only
// bounds reuse for back-to-back navigation with no refresh in between (counts
// don't change without a mutation in this session, matching the app's existing
// no-live-listener behaviour). Callers pass a stable key; the same key across
// functions is what lets them share a fetch.
//
// Spark read budget (tests/load/quota-budget.md): keys are split into
// "structure" (subjects/sections/assignments - reused 10 min, they only change
// through this teacher's own writes, which call invalidateStructure()) and
// everything else (the "inbox": pending submissions, leave/join/seen/redo
// enrollments - 3s, pulled fresh by every refresh via invalidateInbox()). TTLs
// come from js/teacher-reads.js ttlForKey(). The Refresh button and teacher
// switch still clear everything (invalidateReadCache()).
let readCache = new Map(); // key -> { t, promise }
let missingMemo = null; // getMissingWorkCounts() result, see there
function invalidateReadCache() { readCache = new Map(); searchCorpus = null; missingMemo = null; }
function invalidateInbox() {
  for (const k of [...readCache.keys()]) if (!STRUCTURE_KEYS.has(k.slice(k.indexOf("|") + 1))) readCache.delete(k);
}
// Call after EVERY write that adds/renames/deletes a subject, section,
// assignment or enrollment headcount (touchSection() covers assignments), or
// cached names/badges lag up to 10 min. getNotifications() also self-heals once
// if it meets an id the cached structure doesn't know.
function invalidateStructure() {
  for (const k of [...readCache.keys()]) if (STRUCTURE_KEYS.has(k.slice(k.indexOf("|") + 1))) readCache.delete(k);
  missingMemo = null;
  searchCorpus = null;
}
// Submissions the teacher just published/returned in this page: filtered out
// of the bell's cached inbox so it updates without a re-query. Cleared by every
// real inbox refresh.
const resolvedLocally = new Set();

// Reject a promise if it doesn't settle within `ms`. Firestore's SDK retries a
// failed read indefinitely with no error, so a read on a dead connection can
// hang forever; racing it against a timeout lets callers show a retry UI
// instead of a permanent spinner. The underlying request isn't cancelled (the
// SDK has no cancel), it's just no longer awaited.
function withTimeout(promise, ms, message = "Timed out") {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);
}
function cachedOwnerDocs(key, collectionName, ...wheres) {
  // Scope the key to who we're viewing as: admin "view as" swaps whose data
  // ownerScopedQuery returns, and must never serve another teacher's cache.
  const fullKey = state.viewAsEmail + "|" + key;
  const now = Date.now();
  const hit = readCache.get(fullKey);
  if (hit && now - hit.t < ttlForKey(key)) return hit.promise;
  // Always filter by the viewed owner - even for the super admin. These are
  // notification/count/overview rollups, which the UI already narrows to the
  // viewed owner via ownedByViewAs(); the admin-unfiltered ownerScopedQuery
  // would otherwise READ every teacher's whole account deployment-wide on the
  // admin's own landing (a huge, pointless read-quota drain) only to throw all
  // but their own away. Write-path reads still use ownerScopedQuery directly.
  // Edge: pre-migration docs lacking ownerEmail (isLegacyUnowned) won't match
  // this filter, so they no longer surface in the admin's rollups - acceptable
  // on this long-migrated system; a one-time ownerEmail backfill is the fix if
  // any remain.
  const scoped = query(collection(db, collectionName), where("ownerEmail", "==", state.viewAsEmail), ...wheres);
  const promise = getDocs(scoped);
  // Never let a REJECTED read linger in the cache. getNotifications() runs
  // before loadSubjects() on a fresh page load and populates these same keys;
  // if one of its queries failed, a cached rejected promise would be reused by
  // loadSubjects()'s count rollups and take the whole subject list down with
  // it. Evict on failure so a reuse re-queries instead of re-throwing.
  promise.catch(() => { if (readCache.get(fullKey)?.promise === promise) readCache.delete(fullKey); });
  readCache.set(fullKey, { t: now, promise });
  return promise;
}

function el(id) { return document.getElementById(id); }

// ---------- owner-only records (js/private-data.js) ----------
// A section together with its join code and class list (1 extra read).
async function loadSection(sectionId) {
  const [sec, priv] = await Promise.all([
    getDoc(doc(db, "sections", sectionId)),
    getDoc(doc(db, "classPrivate", sectionId)),
  ]);
  return mergeSection(sec.data(), priv.exists() ? priv.data() : null);
}

// Every private section record of the viewed teacher, for lists (one query,
// cached like the sections themselves).
async function sectionPrivates() {
  const snap = await cachedOwnerDocs("privates", "classPrivate");
  return new Map(snap.docs.map((d) => [d.id, d.data()]));
}

// Saves the class list to the private record and the join picker's names, and
// drops the old fields from the section, all or nothing.
async function saveRoster(sectionId, roster) {
  const section = await loadSection(sectionId);
  const ownerEmail = section.ownerEmail || ADMIN_EMAIL;
  const batch = writeBatch(db);
  batch.set(doc(db, "classPrivate", sectionId), { ownerEmail, joinCode: section.joinCode, roster });
  batch.update(doc(db, "sections", sectionId), { roster: deleteField(), joinCode: deleteField() });
  if (section.joinCode) {
    const pointer = await getDoc(doc(db, "joinCodes", section.joinCode));
    // Never take over a code that points to another class.
    if (!pointer.exists() || pointer.data().sectionId === sectionId) {
      batch.set(pointer.ref, { sectionId, ownerEmail, names: rosterNames(roster) }, { merge: true });
    }
  }
  await batch.commit();
  invalidateStructure();
}

// The questions of a quiz (1 read). A quiz not moved yet still has them on the
// assignment.
async function quizQuestions(assignmentId, a) {
  const kept = await getDoc(doc(db, "quizItems", assignmentId));
  return (kept.exists() ? kept.data().questions : a.quiz?.questions) || [];
}

// Names arrive with inconsistent casing depending on source (roster
// upload already uppercases on save, but the Google-account-name
// fallback and submissions.studentName don't) - normalize how they
// *display* everywhere, without touching the stored value.

// Word-by-word match, order-independent and punctuation-insensitive, so
// "narvasa lhian" matches a roster name stored as "Narvasa, Lhian M." -
// every typed word just has to appear somewhere in the name.

// Submitted photos are inline data: URLs (no Storage) - opening one with
// <a href target="_blank"> navigates the browser straight to a raw
// data:image/...;base64,... "page", which desktop and mobile browsers alike
// render unreliably (sometimes just the raw base64 text). Show it in-page
// instead. Wired once via event delegation (below) so any current or future
// [data-photo-src] thumbnail works without per-render rewiring.
function openPhotoLightbox(src, label, opener) {
  const box = el("photo-lightbox");
  const img = el("photo-lightbox-img");
  img.src = src;
  img.alt = label || "";
  box.photoOpener = opener;
  box.classList.remove("hidden");
  el("photo-lightbox-close").focus();
}
function closePhotoLightbox() {
  const box = el("photo-lightbox");
  box.classList.add("hidden");
  if (box.photoOpener?.isConnected) box.photoOpener.focus();
}
function onPhotoLightboxKey(e) {
  if (e.key === "Escape" && !el("photo-lightbox").classList.contains("hidden")) closePhotoLightbox();
}
el("photo-lightbox-close").addEventListener("click", closePhotoLightbox);
el("photo-lightbox").addEventListener("click", (e) => {
  if (e.target.id === "photo-lightbox") closePhotoLightbox();
});
document.addEventListener("keydown", onPhotoLightboxKey);
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-photo-src]");
  if (btn) openPhotoLightbox(btn.dataset.photoSrc, btn.title, btn);
});

// Cascade deletes (subject/section/assignment - each wipes everything
// nested under it, no undo) get a type-to-confirm instead of a plain OK/
// Cancel dialog, since an accidental double-tap can clear a confirm() but
// can't accidentally retype the exact name. Case-sensitive, exact match.
function confirmByTyping(message, name) {
  const typed = prompt(`${message}\n\nType the name exactly to confirm: "${name}"`);
  if (typed === null) return false; // cancelled
  if (typed.trim() !== name) {
    alert("That didn't match - nothing was deleted.");
    return false;
  }
  return true;
}

function genJoinCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

// Canonical production origin. Join links / QR must point here no matter
// which host the teacher generated them from (localhost, a Vercel preview
// URL, or the old github.io copy) - otherwise a link minted off-domain
// leads students to a stale/dead address. Update if the production domain
// ever changes.
const APP_BASE_URL = "https://deped-class-submissions.vercel.app/";

function joinLinkFor(joinCode) {
  return new URL(`student.html?code=${joinCode}`, APP_BASE_URL).href;
}

// Ready-to-paste announcement for a new assignment. The channel students
// actually reach (Messenger group) - complements the EmailJS notify path,
// which misses students with no email. Uses state stashed by openSection().
function buildAssignmentAnnouncement(a) {
  // Materials reuse the same text minus the Due line (they're ungraded,
  // no deadline), plus a direct file link so students can open it at once.
  const isMaterial = a.type === "material";
  return [
    isMaterial ? `📚 New material: ${a.title}` : `📌 New assignment: ${a.title}`,
    `Class: ${state.subjectName || "—"} — ${state.sectionName || "—"}`,
    isMaterial ? "" : `Due: ${a.dueDate || "no deadline"}`,
    isMaterial && a.instructionsLink && !a.protectFile ? `File: ${a.instructionsLink}` : "",
    state.joinCode ? `Open/join here: ${joinLinkFor(state.joinCode)}` : "",
  ].filter(Boolean).join("\n");
}

// Hand the announcement to the native share sheet (phone -> Messenger
// group in one tap); fall back to clipboard, then a plain alert - same
// progressive-fallback pattern as index.html's Copy link button. Never
// throws (a cancelled share sheet rejects, which we swallow).
async function shareAnnouncement(text) {
  if (navigator.share) {
    try { await navigator.share({ text }); return; } catch { /* cancelled or unsupported - fall through */ }
  }
  copyAnnouncement(text);
}

// Always copy, never share sheet - the desktop path, where the native share
// sheet lists only installed desktop apps (no Messenger/Facebook). Teacher
// pastes into Messenger/Facebook in the browser instead.
async function copyAnnouncement(text) {
  try {
    await navigator.clipboard.writeText(text);
    alert("Copied — paste it into Messenger or Facebook.");
  } catch {
    alert(text);
  }
}

// Zero-setup email path: opens the teacher's OWN Gmail with every enrolled
// student in BCC and the announcement pre-written - teacher just hits Send.
// No backend/EmailJS needed. Phones get mailto: (opens the Gmail app) since
// Gmail's mobile web drops the view=cm compose fields.
async function buildEmailClassUrl(a) {
  const enrollSnap = await getDocs(ownerScopedQuery("enrollments", where("sectionId", "==", state.sectionId)));
  const emails = [...new Set(enrollSnap.docs
    .map((d) => d.data())
    .filter((en) => ownedByViewAs(en) && en.status !== "pending")
    .map((en) => (en.studentEmail || "").trim().toLowerCase())
    .filter(Boolean))];
  if (emails.length === 0) return null;

  const subject = `${a.type === "material" ? "New material" : "New assignment"}: ${a.title || ""}`;
  const body = buildAssignmentAnnouncement(a);
  const bcc = emails.join(",");
  const phone = window.matchMedia("(pointer: coarse)").matches;
  const url = phone
    ? `mailto:?bcc=${encodeURIComponent(bcc)}&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
    : `https://mail.google.com/mail/?view=cm&fs=1&bcc=${encodeURIComponent(bcc)}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  return { url, phone, count: emails.length };
}

async function emailClass(a) {
  const built = await buildEmailClassUrl(a);
  if (!built) { alert("No enrolled students with an email yet."); return; }
  const { url, phone } = built;
  if (phone) { location.href = url; return; }
  // No "noopener" feature: with it window.open always returns null, which
  // would hide a real pop-up block. Cut the opener link by hand instead.
  const win = window.open(url, "_blank");
  if (win) win.opener = null;
  else alert("Your browser blocked the pop-up - allow pop-ups for this site, or use the ⋯ menu → Email class (Gmail) on the assignment.");
}

// Renders a QR entirely client-side (qrcodejs CDN global) - the join link
// never leaves the device, no external QR image API involved. The
// subject/section label is baked into the same canvas (not just a sibling
// <p>) so a tight screenshot or print crop of just the code still
// identifies which class it's for.
function renderSectionQR(sectionId, joinCode, label) {
  const container = el(`qr-${sectionId}`);
  if (!container) return;
  container.innerHTML = "";
  if (typeof QRCode === "undefined") {
    container.innerHTML = '<p class="muted">QR code library failed to load.</p>';
    return;
  }
  const qrHolder = document.createElement("div");
  new QRCode(qrHolder, {
    text: joinLinkFor(joinCode),
    width: 160,
    height: 160,
    correctLevel: QRCode.CorrectLevel.M,
  });
  const qrCanvas = qrHolder.querySelector("canvas");
  if (!qrCanvas) {
    // Very old browser - qrcodejs fell back to a <table> instead of
    // canvas. Show the plain QR, skip the baked-in label rather than crash.
    container.appendChild(qrHolder);
    return;
  }
  const labelHeight = 34;
  const composite = document.createElement("canvas");
  composite.width = 160;
  composite.height = 160 + labelHeight;
  const ctx = composite.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, composite.width, composite.height);
  ctx.fillStyle = "#002045";
  ctx.textAlign = "center";
  // Canvas text ignores the page's custom @font-face fonts unless loaded
  // via document.fonts first - not worth the complexity for a small label.
  ctx.font = "bold 13px Arial, sans-serif";
  ctx.fillText(label, composite.width / 2, 16, 150);
  ctx.font = "11px Arial, sans-serif";
  ctx.fillText("Scan to join", composite.width / 2, 30, 150);
  ctx.drawImage(qrCanvas, 0, labelHeight);
  container.appendChild(composite);
}

// ---------- cascade deletes ----------
// Firestore has no server-side cascade - deleting a subject/section/
// assignment doc used to leave everything under it orphaned but still
// fully queryable (a deliberate simplification that stopped being
// tolerable once a deleted subject kept showing up on a student's
// dashboard). These walk the same parent->child chain the rest of the
// app already queries by (subjectId -> sectionId -> assignmentId).
// Both current callers (submissions, enrollments) have owner-gated read
// rules - an unfiltered query would be rejected outright for a non-admin
// teacher (Firestore can't prove ownership without an ownerEmail filter in
// the query itself), so this goes through ownerScopedQuery() like every
// other owner-gated read in this file.
async function deleteWhere(collectionName, field, value) {
  const snap = await getDocs(ownerScopedQuery(collectionName, where(field, "==", value)));
  await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)));
}

// Stamps sections/{id}.assignmentsVersion plus the per-assignment map
// assignmentVersions.<id> so students' cached assignment lists
// (js/assignment-cache.js) re-read ONLY the changed/new assignments (and drop
// deleted ones) on their next load. Call after EVERY assignment add/edit/delete
// with the affected ids - a missed path leaves students on the old copy for up
// to the cache's 6h TTL. Best-effort: never blocks the save. Allowed by the
// existing sections update rule (canActAsOwner).
async function touchSection(sectionId, { changed = [], deleted = [] } = {}) {
  invalidateStructure();
  if (!sectionId) return;
  const now = Date.now();
  const patch = { assignmentsVersion: now };
  changed.filter(Boolean).forEach((id) => { patch[`assignmentVersions.${id}`] = now; });
  deleted.filter(Boolean).forEach((id) => { patch[`assignmentVersions.${id}`] = deleteField(); });
  try {
    await updateDoc(doc(db, "sections", sectionId), patch);
  } catch (err) {
    console.error("touchSection failed (students refresh within 6h):", err);
  }
}

// One-time per section: make sections/{id}.assignmentVersions list EVERY
// assignment in the class (existing timestamps kept), then flag it complete so
// students switch from whole-class refetches to per-assignment deltas. Runs
// when the teacher opens the section (loadAssignments() already has the list).
async function backfillAssignmentVersions(sectionId, assignmentIds) {
  try {
    const sec = (await cachedOwnerDocs("sections", "sections")).docs.find((d) => d.id === sectionId)?.data()
      || (await getDoc(doc(db, "sections", sectionId))).data() || {};
    const map = sec.assignmentVersions || {};
    const keys = Object.keys(map);
    const same = sec.assignmentVersionsComplete === true && keys.length === assignmentIds.length
      && assignmentIds.every((id) => id in map);
    if (same) return;
    const now = Date.now();
    const full = Object.fromEntries(assignmentIds.map((id) => [id, map[id] || now]));
    await updateDoc(doc(db, "sections", sectionId), { assignmentVersions: full, assignmentVersionsComplete: true });
    invalidateStructure();
  } catch (err) {
    console.error("assignmentVersions backfill failed (students do whole-class refetches):", err);
  }
}

// Stamps the student's enrollment.subsVersion in that section so their cached
// submissions (js/student.js, lms.subCache) refetch on next load - call after
// EVERY teacher write that changes what the student sees on a submission
// (publish, return, allow redo, delete, quiz retake). A missed path shows the
// student stale status for up to the cache's 1h TTL. Best-effort: 1 read
// (owner-scoped enrollment lookup) + 1 write, never blocks the action.
async function touchStudentSubs(studentUID, sectionId) {
  if (!studentUID || !sectionId) return;
  try {
    const snap = await getDocs(ownerScopedQuery("enrollments",
      where("studentUID", "==", studentUID), where("sectionId", "==", sectionId)));
    await Promise.all(snap.docs.filter((d) => ownedByViewAs(d.data()))
      .map((d) => updateDoc(d.ref, { subsVersion: Date.now() })));
  } catch (err) {
    console.error("touchStudentSubs failed (student refreshes within 1h):", err);
  }
}

async function cascadeDeleteAssignment(assignmentId) {
  await deleteWhere("submissions", "assignmentId", assignmentId);
  // Returned-version snapshots (see openReview's Return-for-revision handler)
  // share the same ownerEmail as their submission, so ownerScopedQuery reaches
  // them; best-effort so a missing collection/rule never blocks the delete.
  await deleteWhere("submissionAttempts", "assignmentId", assignmentId).catch(() => {});
  // Quiz assignments: answer key + per-student start records. Best-effort,
  // same as above (non-quiz assignments simply have none).
  await deleteWhere("quizAttempts", "assignmentId", assignmentId).catch(() => {});
  await deleteDoc(doc(db, "quizKeys", assignmentId)).catch(() => {});
  const batch = writeBatch(db);
  batch.delete(doc(db, "assignments", assignmentId));
  batch.delete(doc(db, "quizItems", assignmentId));
  await batch.commit();
}

async function cascadeDeleteSection(sectionId) {
  // Read the section's join code first so its joinCodes pointer doc can be
  // removed too - otherwise the code orphans (a dead pointer to a deleted
  // section, and the code stays reserved against genUniqueJoinCode()).
  const { joinCode } = await loadSection(sectionId);
  const assignSnap = await getDocs(query(collection(db, "assignments"), where("sectionId", "==", sectionId)));
  await Promise.all(assignSnap.docs.map((d) => cascadeDeleteAssignment(d.id)));
  await deleteWhere("enrollments", "sectionId", sectionId);
  const batch = writeBatch(db);
  batch.delete(doc(db, "sections", sectionId));
  batch.delete(doc(db, "classPrivate", sectionId));
  if (joinCode) {
    const pointer = await getDoc(doc(db, "joinCodes", joinCode));
    if (pointer.exists() && pointer.data().sectionId === sectionId) batch.delete(pointer.ref);
  }
  await batch.commit();
  // Its lesson plan, after the class itself: rules that are not deployed yet
  // must not block deleting a class.
  if (currentUser.email === ADMIN_EMAIL && state.viewAsEmail === ADMIN_EMAIL) {
    await deleteDoc(doc(db, "lessonPlans", sectionId)).catch(() => {});
  }
}

async function cascadeDeleteSubject(subjectId) {
  const sectionSnap = await getDocs(ownerScopedQuery("sections", where("subjectId", "==", subjectId)));
  await Promise.all(sectionSnap.docs.map((d) => cascadeDeleteSection(d.id)));
  await deleteDoc(doc(db, "subjects", subjectId));
}

// ---------- pending-submission counts (the "who's submitting" badge) ----------
// One pass over every section/assignment (cheap at solo-teacher scale) plus
// one query for pending submissions, rolled up to all three levels at once
// so subject/section/assignment cards can each show their own count without
// separate nested queries per card.
async function getPendingCounts() {
  const [sectionsSnap, assignSnap, subSnap] = await Promise.all([
    cachedOwnerDocs("sections", "sections"),
    cachedOwnerDocs("assignments", "assignments"),
    cachedOwnerDocs("subs:pending", "submissions", where("status", "==", "pending")),
  ]);
  const sectionToSubject = new Map(sectionsSnap.docs.map((d) => [d.id, d.data().subjectId]));
  const assignmentToSection = new Map(assignSnap.docs.map((d) => [d.id, d.data().sectionId]));

  const byAssignment = new Map();
  const bySection = new Map();
  const bySubject = new Map();
  subSnap.forEach((d) => {
    if (!ownedByViewAs(d.data())) return; // admin's unfiltered submissions query includes every teacher's - narrow to mine/legacy
    const assignmentId = d.data().assignmentId;
    const sectionId = assignmentToSection.get(assignmentId);
    const subjectId = sectionToSubject.get(sectionId);
    byAssignment.set(assignmentId, (byAssignment.get(assignmentId) || 0) + 1);
    if (sectionId) bySection.set(sectionId, (bySection.get(sectionId) || 0) + 1);
    if (subjectId) bySubject.set(subjectId, (bySubject.get(subjectId) || 0) + 1);
  });
  return { byAssignment, bySection, bySubject };
}

// Badges are clickable shortcuts: `target` is "subjectId|sectionId|assignmentId"
// with any trailing part left blank when the badge rolls up several (a subject
// or section card). The click handler (see goToPendingFromBadge below) jumps
// straight to the pending work instead of making the teacher drill down.
function pendingBadge(count, target = "") {
  return count ? ` <button type="button" class="status-pending badge-link" data-goto-pending="${escAttr(target)}" title="Go to pending work">${count} pending</button>` : "";
}

// ---------- leave-request counts (mirrors getPendingCounts()/pendingBadge() above) ----------
async function getLeaveRequestCounts() {
  const [sectionsSnap, enrollSnap] = await Promise.all([
    cachedOwnerDocs("sections", "sections"),
    cachedOwnerDocs("enr:leave", "enrollments", where("leaveRequested", "==", true)),
  ]);
  const sectionToSubject = new Map(sectionsSnap.docs.map((d) => [d.id, d.data().subjectId]));

  const bySection = new Map();
  const bySubject = new Map();
  enrollSnap.forEach((d) => {
    if (!ownedByViewAs(d.data())) return; // admin's unfiltered enrollments query includes every teacher's - narrow to mine/legacy
    const sectionId = d.data().sectionId;
    const subjectId = sectionToSubject.get(sectionId);
    bySection.set(sectionId, (bySection.get(sectionId) || 0) + 1);
    if (subjectId) bySubject.set(subjectId, (bySubject.get(subjectId) || 0) + 1);
  });
  return { bySection, bySubject };
}

// ---------- join-approval-waiting counts (mirrors getLeaveRequestCounts() above) ----------
// Students whose enrollment is still status:"pending" - the teacher hasn't
// approved them yet. Surfaced as a subject-card badge so the teacher sees
// who's waiting without opening the bell.
async function getJoinWaitingCounts() {
  const [sectionsSnap, enrollSnap] = await Promise.all([
    cachedOwnerDocs("sections", "sections"),
    cachedOwnerDocs("enr:pending", "enrollments", where("status", "==", "pending")),
  ]);
  const sectionToSubject = new Map(sectionsSnap.docs.map((d) => [d.id, d.data().subjectId]));

  const bySection = new Map();
  const bySubject = new Map();
  enrollSnap.forEach((d) => {
    if (!ownedByViewAs(d.data())) return; // admin's unfiltered query includes every teacher's - narrow to mine/legacy
    const sectionId = d.data().sectionId;
    const subjectId = sectionToSubject.get(sectionId);
    bySection.set(sectionId, (bySection.get(sectionId) || 0) + 1);
    if (subjectId) bySubject.set(subjectId, (bySubject.get(subjectId) || 0) + 1);
  });
  return { bySection, bySubject };
}

function joinWaitingBadge(count) {
  return count ? `<span class="status-pending"> — ${count} waiting to approve</span>` : "";
}

// ---------- missing-work counts (enrolled students who haven't submitted a past-due assignment) ----------
// Per subject: for each assignment (not a material) whose due date has passed,
// count approved-enrolled students in its section who have no submission for
// it, and sum those. Called only from loadSubjects() (the Home grid).
//
// Submitters are counted SERVER-SIDE with getCountFromServer (one tiny count
// query per past-due assignment) instead of downloading every submission doc.
// Submission docs carry the students' photo pages (base64, up to ~1 MB each),
// so the old all-submissions read pulled megabytes on every Home load just to
// count them - the "Home loads slowly" report. A count query returns only a
// number and bills 1 read per 1000 matches. Owner-scoped (ownerEmail ==) like
// every rollup, which firestore.rules' submissions read rule permits for both
// granted teachers and the super admin; two equality filters need no
// composite index. A student has at most one submission per assignment, so
// the doc count equals distinct submitters.
// Spark read budget: this used to download EVERY enrollment (just to count
// heads) and run a count() for every past-due assignment in every subject, on
// every Home visit. Now: only subjects the grid shows (shownSubjectIds),
// headcounts via two count() reads per section (all - pending), and the result
// is reused 15 min (invalidateStructure()/Refresh clear it). If the count
// queries fail, falls back to the old enrollment scan.
async function getMissingWorkCounts(shownSubjectIds) {
  const memoKey = state.viewAsEmail + "|" + [...shownSubjectIds].sort().join(",");
  if (missingMemo && missingMemo.key === memoKey && Date.now() - missingMemo.at < MISSING_TTL_MS) return missingMemo.promise;
  const promise = computeMissingWorkCounts(shownSubjectIds);
  missingMemo = { key: memoKey, at: Date.now(), promise };
  promise.catch(() => { if (missingMemo?.promise === promise) missingMemo = null; });
  return promise;
}

async function sectionHeadcounts(sectionIds) {
  const enrolledBySection = new Map();
  try {
    const countOf = (...wheres) => getCountFromServer(query(collection(db, "enrollments"),
      where("ownerEmail", "==", state.viewAsEmail), ...wheres)).then((snap) => snap.data().count);
    await Promise.all(sectionIds.map(async (id) => {
      const [total, pending] = await Promise.all([
        countOf(where("sectionId", "==", id)),
        countOf(where("sectionId", "==", id), where("status", "==", "pending")),
      ]);
      enrolledBySection.set(id, approvedHeadcount(total, pending));
    }));
  } catch (err) {
    console.warn("headcount count() failed, scanning enrollments instead:", err);
    enrolledBySection.clear();
    const enrollSnap = await cachedOwnerDocs("enrollments", "enrollments");
    enrollSnap.forEach((d) => {
      const e = d.data();
      if (!ownedByViewAs(e) || e.status === "pending") return;
      enrolledBySection.set(e.sectionId, (enrolledBySection.get(e.sectionId) || 0) + 1);
    });
  }
  return enrolledBySection;
}

async function computeMissingWorkCounts(shownSubjectIds) {
  const [sectionsSnap, assignSnap] = await Promise.all([
    cachedOwnerDocs("sections", "sections"),
    cachedOwnerDocs("assignments", "assignments"),
  ]);
  const sectionToSubject = new Map(sectionsSnap.docs.map((d) => [d.id, d.data().subjectId]));

  // Manila "today" (UTC+8), matching js/student.js isPastDue: work is open
  // through the whole due date, so only dueDate < today counts as missing.
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

  // Past-due graded assignments in subjects the grid shows.
  const pastDue = assignSnap.docs.filter((d) => {
    const a = d.data();
    return ownedByViewAs(a) && a.type !== "material" && a.dueDate && a.dueDate < today
      && shownSubjectIds.has(sectionToSubject.get(a.sectionId));
  });
  // Approved-enrolled headcount per section (a pending join isn't a live
  // student yet, so it can't be "missing" work).
  const enrolledBySection = await sectionHeadcounts([...new Set(pastDue.map((d) => d.data().sectionId))]);
  const targets = pastDue.filter((d) => (enrolledBySection.get(d.data().sectionId) || 0) > 0);
  const counts = await Promise.all(targets.map((d) =>
    getCountFromServer(query(collection(db, "submissions"),
      where("ownerEmail", "==", state.viewAsEmail), where("assignmentId", "==", d.id)))
      .then((snap) => snap.data().count)));

  const bySubject = new Map();
  targets.forEach((d, i) => {
    const a = d.data();
    const missing = Math.max(0, (enrolledBySection.get(a.sectionId) || 0) - counts[i]);
    if (!missing) return;
    const subjectId = sectionToSubject.get(a.sectionId);
    if (subjectId) bySubject.set(subjectId, (bySubject.get(subjectId) || 0) + missing);
  });
  return { bySubject };
}

function missingWorkBadge(count) {
  return count ? `<span class="status-pending"> — ${count} missing</span>` : "";
}

function leaveBadge(count, target = "") {
  return count ? ` <button type="button" class="status-pending badge-link" data-goto-leave-badge="${escAttr(target)}" title="Go to leave requests">${count} leave request${count > 1 ? "s" : ""}</button>` : "";
}

// ---------- pending invites (invite-by-email auto-join, mirrors getPendingCounts()/getLeaveRequestCounts() above) ----------
async function getPendingInvites() {
  const snap = await getDocs(ownerScopedQuery("invites"));
  const bySection = new Map();
  snap.forEach((d) => {
    if (!ownedByViewAs(d.data())) return; // admin's unfiltered invites query includes every teacher's - narrow to mine/legacy
    const sectionId = d.data().sectionId;
    if (!bySection.has(sectionId)) bySection.set(sectionId, []);
    bySection.get(sectionId).push({ ...d.data(), id: d.id });
  });
  return bySection;
}

// ---------- master lists (reusable name+email rosters, independent of any
// subject/section - see buildMasterListFromSection()/applyMasterListToSection()
// below) ----------
async function getMasterLists() {
  const snap = await getDocs(ownerScopedQuery("masterLists"));
  return snap.docs
    .filter((d) => ownedByViewAs(d.data()))
    .map((d) => ({ ...d.data(), id: d.id }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Creates one invites doc per given {name, email} student not already
// enrolled in or invited to this section (by lowercased email) - same
// doc shape as the one-at-a-time "Invite by email" form, just looped.
// Shared by both the master-list apply and the paste-a-list bulk box.
async function inviteStudentsToSection(students, sectionId, sectionName, pendingInvites) {
  const enrollSnap = await getDocs(ownerScopedQuery("enrollments", where("sectionId", "==", sectionId)));
  const enrolledEmails = new Set(
    enrollSnap.docs.filter((d) => ownedByViewAs(d.data())).map((d) => (d.data().studentEmail || "").toLowerCase())
  );
  const invitedEmails = new Set(pendingInvites.map((inv) => (inv.studentEmail || "").toLowerCase()));

  const toInvite = students.filter((s) => s.email && !enrolledEmails.has(s.email.toLowerCase()) && !invitedEmails.has(s.email.toLowerCase()));
  const skippedEnrolled = students.filter((s) => s.email && enrolledEmails.has(s.email.toLowerCase())).length;
  const skippedInvited = students.filter((s) => s.email && invitedEmails.has(s.email.toLowerCase())).length;

  await Promise.all(toInvite.map((student) => setDoc(doc(db, "invites", inviteDocId(sectionId, student.email)), {
    studentEmail: student.email.toLowerCase(),
    studentName: student.name,
    subjectId: state.subjectId,
    subjectName: state.subjectName,
    sectionId,
    sectionName,
    teacherName: state.subjectOwnerName,
    ownerEmail: state.viewAsEmail,
    createdAt: serverTimestamp(),
  })));

  return { invited: toInvite.length, skippedEnrolled, skippedInvited };
}

// Bulk-invites every student in a saved master list into this section,
// skipping anyone already enrolled/invited, then links the list to the
// section so future enrollees sync back into it (see syncEnrolleesToMasterList()).
async function applyMasterListToSection(listId, sectionId, sectionName, pendingInvites) {
  const list = (await getDoc(doc(db, "masterLists", listId))).data();
  const result = await inviteStudentsToSection(list.students || [], sectionId, sectionName, pendingInvites);
  await updateDoc(doc(db, "sections", sectionId), { masterListId: listId });
  return result;
}

// Add-student panel (Show QR / Invite by email / Apply a saved student
// list) - lives inside an opened section (#view-section, #add-student-panel)
// rather than on the section-list card, so it's visible right where a
// teacher looks for it instead of needing to be found before clicking Open.
function renderAddStudentPanel(container, sectionId, section, pendingInvites, masterLists) {
  container.innerHTML = `
    <details style="margin-top:0.5rem;" data-qr-toggle="${escAttr(sectionId)}">
      <summary class="muted" style="cursor:pointer;">Show QR</summary>
      <div style="margin-top:0.5rem;">
        <p class="muted" style="margin:0 0 0.35rem;"><strong>${escAttr(state.subjectName || "—")}</strong> — ${escAttr(section.sectionName)}</p>
        <div id="qr-${escAttr(sectionId)}" class="qr-code"></div>
        <p class="muted">Scan to join, or share this link:<br>
          <a href="${escAttr(joinLinkFor(section.joinCode))}" target="_blank" rel="noopener">${escAttr(joinLinkFor(section.joinCode))}</a></p>
        <button type="button" class="secondary" data-copy-join="${escAttr(joinLinkFor(section.joinCode))}">Copy join link</button>
        <p class="muted" style="font-size:0.85em;">Tip for students: after scanning, tap "Open in Safari/Chrome" on the banner that pops up — don't use the in-scanner preview, sign-in won't work there.</p>
      </div>
    </details>
    <details style="margin-top:0.5rem;">
      <summary class="muted" style="cursor:pointer;">Invite by email</summary>
      <div style="margin-top:0.5rem;">
        <p class="muted" style="margin:0 0 0.5rem;">Adds a student by their Gmail address — they're enrolled automatically the moment they sign in with that address, no email/click-to-accept step needed. Use this for students who can't reliably use the join code/QR.</p>
        <form class="invite-form">
          <label>Student's Gmail address</label>
          <input class="invite-email" type="email" required placeholder="name@gmail.com" />
          <label>Student's name (as it should appear on your roster)</label>
          ${section.roster?.length ? `
          <select class="invite-name-select">
            ${rosterNames(section.roster).map((name) => `<option value="${escAttr(name)}">${escAttr(name)}</option>`).join("")}
            <option value="__other__">Other (type a name)</option>
          </select>
          <input class="invite-name" placeholder="e.g. Alcaide, Led Jervis J." style="display:none;" />` : `
          <input class="invite-name" required placeholder="e.g. Alcaide, Led Jervis J." />`}
          <button type="submit">Send invite</button>
        </form>
        <p class="invite-message muted"></p>
        <details style="margin-top:0.5rem;">
          <summary class="muted" style="cursor:pointer;">Or paste a whole list</summary>
          <div style="margin-top:0.5rem;">
            <p class="muted" style="margin:0 0 0.35rem;">Paste your class list — <strong>Name, name@gmail.com</strong> per line, or name and email on separate lines, or Name/Email columns from a spreadsheet. Numbering like "1." is fine. Invites everyone at once; already-enrolled/invited students are skipped.</p>
            <textarea class="bulk-invite-paste" rows="6" placeholder="1. Juan Dela Cruz&#10;juan.delacruz@example.com&#10;2. Maria Santos&#10;maria.santos@example.com"></textarea>
            <button type="button" class="bulk-invite-btn">Invite everyone pasted</button>
            <p class="bulk-invite-message muted"></p>
          </div>
        </details>
        <div class="invite-pending">
          ${pendingInvites.length ? pendingInvites.map((inv) => `
            <div style="display:flex; align-items:center; gap:0.5rem; margin-top:0.35rem;">
              <span class="muted">Pending: ${escAttr(displayStudentName(inv.studentName))} (${escAttr(inv.studentEmail || "")})</span>
              <button type="button" class="secondary" data-cancel-invite="${escAttr(inv.id)}">Cancel</button>
            </div>`).join("") : ""}
        </div>
      </div>
    </details>
    <details style="margin-top:0.5rem;">
      <summary class="muted" style="cursor:pointer;">Apply a saved student list</summary>
      <div style="margin-top:0.5rem;">
        ${masterLists.length ? `
        <select class="master-list-select">
          <option value="">Choose a list…</option>
          ${masterLists.map((l) => `<option value="${escAttr(l.id)}">${escAttr(l.name)} (${l.students.length})</option>`).join("")}
        </select>
        <button type="button" class="apply-master-list-btn">Invite everyone in this list</button>` : `
        <p class="muted">No saved lists yet — build one from an already-enrolled section's Enrolled Students page, or add one from Student Lists in the header.</p>`}
        <p class="apply-master-list-message muted"></p>
      </div>
    </details>`;

  // QR draw deferred until the "Show QR" <details> is actually opened -
  // most teachers never open it, so this also skips loading qrcodejs
  // (see loadScriptOnce()) until it's really needed.
  let qrRendered = false;
  container.querySelector("[data-qr-toggle]").addEventListener("toggle", async (e) => {
    if (!e.target.open || qrRendered) return;
    qrRendered = true;
    await loadScriptOnce(QRCODEJS_CDN_URL);
    renderSectionQR(sectionId, section.joinCode, `${state.subjectName || "—"} — ${section.sectionName}`);
  });
  container.querySelectorAll("[data-copy-join]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copyJoin);
        const prev = b.textContent;
        b.textContent = "Copied!";
        setTimeout(() => { b.textContent = prev; }, 1500);
      } catch {
        // Clipboard API blocked (insecure context / old browser) - hand
        // the link to a prompt so the teacher can copy it by hand.
        prompt("Copy this join link:", b.dataset.copyJoin);
      }
    }));
  const nameSelect = container.querySelector(".invite-name-select");
  if (nameSelect) {
    const textInput = nameSelect.parentElement.querySelector(".invite-name");
    const sync = () => {
      const isOther = nameSelect.value === "__other__";
      textInput.style.display = isOther ? "" : "none";
      textInput.required = isOther;
      if (isOther) textInput.focus();
    };
    nameSelect.addEventListener("change", sync);
    sync();
  }
  container.querySelector(".invite-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const email = form.querySelector(".invite-email").value.trim().toLowerCase();
    const select = form.querySelector(".invite-name-select");
    const studentName = (select && select.value !== "__other__"
      ? select.value
      : form.querySelector(".invite-name").value).trim();
    const msg = container.querySelector(".invite-message");
    const btn = form.querySelector("button");
    btn.disabled = true;
    try {
      // Id = sectionId_email so firestore.rules can check the invite exists
      // before letting the student enroll as "approved".
      await setDoc(doc(db, "invites", inviteDocId(sectionId, email)), {
        studentEmail: email,
        studentName,
        subjectId: state.subjectId,
        subjectName: state.subjectName,
        sectionId,
        sectionName: section.sectionName,
        teacherName: state.subjectOwnerName,
        ownerEmail: state.viewAsEmail,
        createdAt: serverTimestamp(),
      });
      msg.textContent = `Invited ${studentName} — they'll join automatically once they sign in with ${email}.`;
      await refreshAddStudentPanel(sectionId, container);
    } catch (err) {
      msg.textContent = err && err.code === "permission-denied"
        ? `${email} is already invited to this section (see the pending list), or you don't own it.`
        : "Invite failed: " + friendlyError(err);
      btn.disabled = false;
    }
  });
  container.querySelectorAll("[data-cancel-invite]").forEach((b) =>
    b.addEventListener("click", async () => {
      await deleteDoc(doc(db, "invites", b.dataset.cancelInvite));
      await refreshAddStudentPanel(sectionId, container);
    }));
  const bulkBtn = container.querySelector(".bulk-invite-btn");
  bulkBtn.addEventListener("click", async () => {
    const parsed = parseMasterListPaste(container.querySelector(".bulk-invite-paste").value);
    const msg = container.querySelector(".bulk-invite-message");
    if (!parsed.length) {
      msg.textContent = 'No name + email lines found. Use "Name, email" — one per line.';
      return;
    }
    bulkBtn.disabled = true;
    msg.textContent = "Inviting...";
    try {
      const r = await inviteStudentsToSection(parsed, sectionId, section.sectionName, pendingInvites);
      msg.textContent = `Invited ${r.invited}. Skipped ${r.skippedEnrolled} already enrolled, ${r.skippedInvited} already invited.`;
      await refreshAddStudentPanel(sectionId, container);
    } catch (err) {
      msg.textContent = "Bulk invite failed: " + err.message;
      bulkBtn.disabled = false;
    }
  });
  const applyBtn = container.querySelector(".apply-master-list-btn");
  if (applyBtn) {
    applyBtn.addEventListener("click", async () => {
      const select = applyBtn.parentElement.querySelector(".master-list-select");
      const listId = select.value;
      if (!listId) return;
      const msg = container.querySelector(".apply-master-list-message");
      applyBtn.disabled = true;
      msg.textContent = "Inviting...";
      try {
        const result = await applyMasterListToSection(listId, sectionId, section.sectionName, pendingInvites);
        msg.textContent = `Invited ${result.invited}. Skipped ${result.skippedEnrolled} already enrolled, ${result.skippedInvited} already invited.`;
        await refreshAddStudentPanel(sectionId, container);
      } catch (err) {
        msg.textContent = "Couldn't apply list: " + err.message;
        applyBtn.disabled = false;
      }
    });
  }
}

async function refreshAddStudentPanel(sectionId, container) {
  const section = await loadSection(sectionId);
  const [invitesBySection, masterLists] = await Promise.all([getPendingInvites(), getMasterLists()]);
  renderAddStudentPanel(container, sectionId, section, invitesBySection.get(sectionId) || [], masterLists);
}

// Keeps a section's linked master list caught up with newly enrolled
// students, so "Build list from section" doesn't need re-running by hand
// every time someone new joins. Never touches an existing list entry -
// same no-clobber rule as buildMasterListFromSection's initial snapshot.
async function syncEnrolleesToMasterList(sectionData, enrollments) {
  if (!sectionData.masterListId) return null;
  const listRef = doc(db, "masterLists", sectionData.masterListId);
  const listSnap = await getDoc(listRef);
  if (!listSnap.exists()) return null;
  const list = listSnap.data();
  const existingEmails = new Set((list.students || []).map((s) => (s.email || "").toLowerCase()));
  const newStudents = [];
  for (const e of enrollments) {
    const email = (e.studentEmail || "").toLowerCase();
    if (!email || existingEmails.has(email)) continue;
    existingEmails.add(email);
    newStudents.push({ name: e.studentName, email, gender: "" });
  }
  if (newStudents.length > 0) {
    await updateDoc(listRef, {
      students: [...(list.students || []), ...newStudents],
      updatedAt: serverTimestamp(),
    });
  }
  return { listName: list.name, synced: newStudents.length };
}

// Pulls current names from live enrollments into a saved master list -
// list entries are snapshots taken when the list was built/synced, so a
// student who later fixed their name (renameStudentEverywhere updates
// enrollments + submissions, never the master list) leaves the list stale.
// Matches by email (the stable key; names change, emails don't); entries
// with no email or no matching enrollment are left as-is.
async function refreshMasterListNames(listId) {
  const enrollSnap = await getDocs(ownerScopedQuery("enrollments"));
  const nameByEmail = new Map();
  enrollSnap.docs.filter((d) => ownedByViewAs(d.data())).forEach((d) => {
    const e = d.data();
    const email = (e.studentEmail || "").toLowerCase();
    if (email && e.studentName) nameByEmail.set(email, e.studentName);
  });
  const list = (await getDoc(doc(db, "masterLists", listId))).data();
  let changed = 0;
  const students = (list.students || []).map((s) => {
    const fresh = nameByEmail.get((s.email || "").toLowerCase());
    if (fresh && fresh !== s.name) { changed++; return { ...s, name: fresh }; }
    return s;
  });
  if (changed > 0) await updateDoc(doc(db, "masterLists", listId), { students, updatedAt: serverTimestamp() });
  return changed;
}

// Order/punctuation/case-insensitive name parts: "MERCADO, NATHANIEL G."
// and "Nathaniel Mercado G" tokenize to the same set. Basis for both dedupe
// name-matching and look-alike flagging below.
function nameTokens(name) {
  return (name || "").replace(/[.,]/g, " ").trim().split(/\s+/).filter(Boolean).map((t) => t.toUpperCase());
}
// Strict signature - every token kept (middle initials stay significant),
// only order/case/punctuation ignored. Two names match only when they carry
// the exact same set of parts. Used for *auto-removal*.
function normalizeName(name) {
  return nameTokens(name).sort().join(" ");
}
// Loose signature for *review flagging only*, never auto-removal: drops
// single-letter tokens (middle initials), so "MERCADO, NATHANIEL G." and
// "Nathaniel Mercado" collapse to one person key. Safe to be loose here
// because the teacher confirms every removal by hand.
function personKey(name) {
  const full = nameTokens(name);
  const trimmed = full.filter((t) => t.length > 1);
  return (trimmed.length ? trimmed : full).sort().join(" ");
}

// Removes only *certain* duplicates - same email (case/space-insensitive),
// or, for blank-email manual entries, the same normalized name - keeping the
// first occurrence. Look-alikes that differ by email or middle initial are
// deliberately left in place for findMasterListSuspects() to surface for
// manual review, so a genuinely distinct student is never silently dropped.
async function dedupeMasterList(listId) {
  const list = (await getDoc(doc(db, "masterLists", listId))).data();
  const seen = new Set();
  const kept = [];
  for (const s of list.students || []) {
    const email = (s.email || "").trim().toLowerCase();
    const key = email ? `email:${email}` : `name:${normalizeName(s.name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(s);
  }
  const removed = (list.students || []).length - kept.length;
  if (removed > 0) await updateDoc(doc(db, "masterLists", listId), { students: kept, updatedAt: serverTimestamp() });
  return removed;
}

// Groups the (post-dedupe) list by loose person key and returns every group
// with 2+ members - suspected same-person entries that differ by email or
// middle initial, for the teacher to review and prune by hand.
async function findMasterListSuspects(listId) {
  const list = (await getDoc(doc(db, "masterLists", listId))).data();
  const groups = new Map();
  (list.students || []).forEach((s) => {
    const key = personKey(s.name);
    if (!key) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  });
  return [...groups.values()].filter((g) => g.length > 1);
}

// Removes one entry (matched by name + email) from a saved list - backs the
// per-row Remove buttons in the look-alike review panel.
async function removeStudentFromMasterList(listId, name, email) {
  const list = (await getDoc(doc(db, "masterLists", listId))).data();
  const students = list.students || [];
  const idx = students.findIndex((s) => s.name === name && (s.email || "") === (email || ""));
  if (idx === -1) return;
  students.splice(idx, 1);
  await updateDoc(doc(db, "masterLists", listId), { students, updatedAt: serverTimestamp() });
}

let lastNotifications = { submissions: [], leaves: [], totalCount: 0, error: false };

// One combined fetch that resolves ids to display names (unlike
// getPendingCounts()/getLeaveRequestCounts() above, which only need ids
// because they're rendered inside a view that already has that context)
// - this powers the header-wide notification dropdown, which has no
// surrounding context of its own.
let lastStructureHeal = 0;
async function getNotifications({ local = false } = {}) {
  // Landing entry point: start each refresh with a fresh INBOX (pending /
  // leave / join / redo) so badges reflect current data; the structure
  // (subjects/sections/assignments) stays cached - it only changes through this
  // teacher's own writes (invalidateStructure()). local:true (after a Publish /
  // Return) reuses the cached inbox minus resolvedLocally - zero reads.
  if (!local) { invalidateInbox(); resolvedLocally.clear(); }
  const peek = (key) => {
    const hit = local && readCache.get(state.viewAsEmail + "|" + key);
    return hit ? hit.promise : null;
  };
  const inbox = (key, coll, ...wheres) => peek(key) || cachedOwnerDocs(key, coll, ...wheres);
  const [subjectsSnap, sectionsSnap, assignSnap, pendingSnap, leaveSnap, joinSnap, redoSnap] = await Promise.all([
    cachedOwnerDocs("subjects", "subjects"),
    cachedOwnerDocs("sections", "sections"),
    cachedOwnerDocs("assignments", "assignments"),
    inbox("subs:pending", "submissions", where("status", "==", "pending")),
    inbox("enr:leave", "enrollments", where("leaveRequested", "==", true)),
    inbox("enr:seen", "enrollments", where("seen", "==", false)),
    inbox("subs:resubmit", "submissions", where("resubmitRequested", "==", true)),
  ]);

  // Self-heal: an inbox item pointing at an assignment/section the cached
  // structure doesn't know (created in another tab/device, or a missed
  // invalidateStructure()) refetches the structure once instead of being
  // dropped by the orphan filter below. Rate-limited, since genuinely orphaned
  // legacy docs would otherwise trigger it on every refresh.
  const knownAssignments = new Set(assignSnap.docs.map((d) => d.id));
  const knownSections = new Set(sectionsSnap.docs.map((d) => d.id));
  const unknown = [...pendingSnap.docs, ...redoSnap.docs].some((d) => !knownAssignments.has(d.data().assignmentId))
    || [...leaveSnap.docs, ...joinSnap.docs].some((d) => !knownSections.has(d.data().sectionId));
  if (unknown && Date.now() - lastStructureHeal > 10 * 60 * 1000) {
    lastStructureHeal = Date.now();
    invalidateStructure();
    return getNotifications({ local: true });
  }

  const subjectNames = new Map(subjectsSnap.docs.map((d) => [d.id, d.data().name]));
  const sections = new Map(sectionsSnap.docs.map((d) => [d.id, d.data()]));
  const assignments = new Map(assignSnap.docs.map((d) => [d.id, d.data()]));

  // Orphan-notification filter: a stray submission/enrollment doc whose
  // parent subject/section/assignment was deleted (old data predating the
  // cascade delete, or a partial cascade) otherwise renders as a dead
  // "(deleted subject) > (deleted section)" row that goes nowhere useful
  // when clicked. Hide any notification whose parent chain is broken.
  // Display-only - the underlying docs are left untouched.
  const sectionAlive = (sectionId) => {
    const s = sections.get(sectionId);
    return !!s && subjectNames.has(s.subjectId);
  };
  const assignmentAlive = (assignmentId) => {
    const a = assignments.get(assignmentId);
    return !!a && sectionAlive(a.sectionId);
  };

  const submissionCounts = new Map();
  pendingSnap.forEach((d) => {
    if (!ownedByViewAs(d.data())) return; // admin's unfiltered submissions query includes every teacher's - narrow to mine/legacy
    if (resolvedLocally.has(d.id)) return; // just published/returned in this page
    const assignmentId = d.data().assignmentId;
    submissionCounts.set(assignmentId, (submissionCounts.get(assignmentId) || 0) + 1);
  });
  const submissions = [...submissionCounts.entries()].filter(([assignmentId]) => assignmentAlive(assignmentId)).map(([assignmentId, count]) => {
    const a = assignments.get(assignmentId) || {};
    const section = sections.get(a.sectionId) || {};
    return {
      assignmentId,
      sectionId: a.sectionId,
      subjectId: section.subjectId,
      title: a.title || "(deleted assignment)",
      sectionName: section.sectionName || "(deleted section)",
      subjectName: subjectNames.get(section.subjectId) || "(deleted subject)",
      count,
    };
  });

  const leaveCounts = new Map();
  leaveSnap.forEach((d) => {
    if (!ownedByViewAs(d.data())) return; // admin's unfiltered enrollments query includes every teacher's - narrow to mine/legacy
    const sectionId = d.data().sectionId;
    leaveCounts.set(sectionId, (leaveCounts.get(sectionId) || 0) + 1);
  });
  const leaves = [...leaveCounts.entries()].filter(([sectionId]) => sectionAlive(sectionId)).map(([sectionId, count]) => {
    const section = sections.get(sectionId) || {};
    return {
      sectionId,
      subjectId: section.subjectId,
      sectionName: section.sectionName || "(deleted section)",
      subjectName: subjectNames.get(section.subjectId) || "(deleted subject)",
      count,
    };
  });

  // "Who joined" - grouped by section like leaves, but with names inline
  // (not just a count) since the whole point is knowing who, not just how
  // many. Marked seen (js/teacher.js renderNotifDropdown's click handler)
  // once the teacher's actually looked at the dropdown, not on every silent
  // background refresh - see the seen:false comment in js/student.js's
  // enroll() for why unseen is query-able with no backfill.
  const joinsBySection = new Map();
  joinSnap.forEach((d) => {
    if (!ownedByViewAs(d.data())) return; // admin's unfiltered enrollments query includes every teacher's - narrow to mine/legacy
    const data = d.data();
    if (!joinsBySection.has(data.sectionId)) joinsBySection.set(data.sectionId, []);
    joinsBySection.get(data.sectionId).push({ enrollmentId: d.id, studentName: data.studentName, status: data.status });
  });
  const joins = [...joinsBySection.entries()].filter(([sectionId]) => sectionAlive(sectionId)).map(([sectionId, students]) => {
    const section = sections.get(sectionId) || {};
    return {
      sectionId,
      subjectId: section.subjectId,
      sectionName: section.sectionName || "(deleted section)",
      subjectName: subjectNames.get(section.subjectId) || "(deleted subject)",
      students,
    };
  });

  // Redo requests - a student asked to reopen a graded submission (see
  // js/student.js's "Request to redo"). Grouped by assignment, same shape as
  // pending submissions above.
  const redoCounts = new Map();
  redoSnap.forEach((d) => {
    if (!ownedByViewAs(d.data())) return; // admin's unfiltered submissions query includes every teacher's - narrow to mine/legacy
    if (resolvedLocally.has(d.id)) return; // just handled in this page
    const assignmentId = d.data().assignmentId;
    redoCounts.set(assignmentId, (redoCounts.get(assignmentId) || 0) + 1);
  });
  const redos = [...redoCounts.entries()].filter(([assignmentId]) => assignmentAlive(assignmentId)).map(([assignmentId, count]) => {
    const a = assignments.get(assignmentId) || {};
    const section = sections.get(a.sectionId) || {};
    return {
      assignmentId,
      sectionId: a.sectionId,
      subjectId: section.subjectId,
      title: a.title || "(deleted assignment)",
      sectionName: section.sectionName || "(deleted section)",
      subjectName: subjectNames.get(section.subjectId) || "(deleted subject)",
      count,
    };
  });

  const totalCount =
    submissions.reduce((sum, s) => sum + s.count, 0) +
    leaves.reduce((sum, l) => sum + l.count, 0) +
    joins.reduce((sum, j) => sum + j.students.length, 0) +
    redos.reduce((sum, r) => sum + r.count, 0);

  return { submissions, leaves, joins, redos, totalCount };
}

async function refreshNotifications(opts) {
  try {
    const data = await getNotifications(opts);
    lastNotifications = { ...data, error: false, errorDetail: null };
  } catch (err) {
    console.error("notifications load failed (bell badge only):", err);
    lastNotifications = { ...lastNotifications, error: true, errorDetail: err };
  }
  const countEl = el("notif-count");
  countEl.textContent = lastNotifications.totalCount;
  countEl.classList.toggle("hidden", lastNotifications.totalCount === 0);
  el("notif-bell").setAttribute("aria-label",
    lastNotifications.totalCount ? `Notifications, ${lastNotifications.totalCount} unread` : "Notifications");
}

function closeNotifDropdown() {
  el("notif-dropdown").classList.add("hidden");
}

// Header dropdowns (notifications, photo ZIPs, global search) are position:fixed
// and placed from the trigger's rect on open, so they stay fully on-screen no
// matter where the wrapping flex header pushes the trigger. Fixes the old bug
// where a `right:0` panel grew off the left edge once the header wrapped.
// matchWidth: search suggestions span the (wide) search box; bell panels keep
// their natural width, right-aligned to the trigger then clamped to the viewport.
function positionDropdown(anchorEl, dropdownEl, matchWidth = false) {
  const r = anchorEl.getBoundingClientRect();
  const margin = 8;
  dropdownEl.style.position = "fixed";
  dropdownEl.style.top = `${r.bottom + 6}px`;
  dropdownEl.style.right = "auto";
  if (matchWidth) {
    const width = Math.min(r.width, window.innerWidth - 2 * margin);
    dropdownEl.style.width = `${width}px`;
    dropdownEl.style.left = `${Math.max(margin, Math.min(r.left, window.innerWidth - width - margin))}px`;
  } else {
    const width = Math.min(dropdownEl.offsetWidth || 280, window.innerWidth - 2 * margin);
    const left = Math.max(margin, Math.min(r.right - width, window.innerWidth - width - margin));
    dropdownEl.style.left = `${left}px`;
  }
}

function renderNotifDropdown() {
  const { submissions, leaves, joins, redos = [], error } = lastNotifications;
  const dropdown = el("notif-dropdown");

  if (error) {
    dropdown.innerHTML = '<p class="muted" style="padding:0.5rem 0.75rem;">Couldn\'t load notifications.</p>';
    return;
  }
  if (submissions.length === 0 && leaves.length === 0 && joins.length === 0 && redos.length === 0) {
    dropdown.innerHTML = '<p class="muted" style="padding:0.5rem 0.75rem;">You\'re all caught up.</p>';
    return;
  }

  const submissionRows = submissions.map((s) => `
    <button class="notif-item" data-goto-assignment="${escAttr(s.subjectId)}|${escAttr(s.sectionId)}|${escAttr(s.assignmentId)}">
      ${escAttr(s.title)} <span class="muted">(${escAttr(s.subjectName)} &rsaquo; ${escAttr(s.sectionName)})</span> — ${s.count} pending
    </button>`).join("");
  const leaveRows = leaves.map((l) => `
    <button class="notif-item" data-goto-leave="${escAttr(l.subjectId)}|${escAttr(l.sectionId)}">
      ${escAttr(l.subjectName)} &rsaquo; ${escAttr(l.sectionName)} — ${l.count} leave request${l.count > 1 ? "s" : ""}
    </button>`).join("");
  const joinRows = joins.map((j) => {
    const pendingCount = j.students.filter((s) => s.status === "pending").length;
    const names = j.students.map((s) => escAttr(displayStudentName(s.studentName)) + (s.status === "pending" ? " (needs approval)" : "")).join(", ");
    return `
    <button class="notif-item" data-goto-join="${escAttr(j.subjectId)}|${escAttr(j.sectionId)}">
      ${names} ${pendingCount ? "want to join" : "joined"} <span class="muted">(${escAttr(j.subjectName)} &rsaquo; ${escAttr(j.sectionName)})</span>
    </button>`;
  }).join("");
  const redoRows = redos.map((r) => `
    <button class="notif-item" data-goto-assignment="${escAttr(r.subjectId)}|${escAttr(r.sectionId)}|${escAttr(r.assignmentId)}">
      ${escAttr(r.title)} <span class="muted">(${escAttr(r.subjectName)} &rsaquo; ${escAttr(r.sectionName)})</span> — ${r.count} redo request${r.count > 1 ? "s" : ""}
    </button>`).join("");

  dropdown.innerHTML =
    (joins.length ? `<div class="notif-group-label">Join requests</div>${joinRows}` : "") +
    (redos.length ? `<div class="notif-group-label">Redo requests</div>${redoRows}` : "") +
    (submissions.length ? `<div class="notif-group-label">Pending submissions</div>${submissionRows}` : "") +
    (leaves.length ? `<div class="notif-group-label">Leave requests</div>${leaveRows}` : "");

  dropdown.querySelectorAll("[data-goto-assignment]").forEach((b) =>
    b.addEventListener("click", () => {
      const [subjectId, sectionId, assignmentId] = b.dataset.gotoAssignment.split("|");
      goToAssignment(subjectId, sectionId, assignmentId);
    }));
  dropdown.querySelectorAll("[data-goto-leave]").forEach((b) =>
    b.addEventListener("click", () => {
      const [subjectId, sectionId] = b.dataset.gotoLeave.split("|");
      goToLeaveRequests(subjectId, sectionId);
    }));
  dropdown.querySelectorAll("[data-goto-join]").forEach((b) =>
    b.addEventListener("click", () => {
      const [subjectId, sectionId] = b.dataset.gotoJoin.split("|");
      const j = joins.find((x) => x.sectionId === sectionId);
      // Only clear the "seen" flag for already-approved (invited) joins - a
      // pending one keeps nagging the bell until the teacher actually approves
      // it in Enrolled Students (approve sets seen:true then).
      const seenIds = (j?.students || []).filter((s) => s.status !== "pending").map((s) => s.enrollmentId);
      goToNewJoins(subjectId, sectionId, seenIds);
    }));
}

el("notif-bell").addEventListener("click", async (e) => {
  e.stopPropagation();
  const dropdown = el("notif-dropdown");
  if (!dropdown.classList.contains("hidden")) {
    closeNotifDropdown();
    return;
  }
  el("photos-dropdown").classList.add("hidden"); // stopPropagation skips its outside-click close
  await refreshNotifications();
  renderNotifDropdown();
  dropdown.classList.remove("hidden");
  positionDropdown(el("notif-bell"), dropdown);
});

document.addEventListener("click", (e) => {
  if (!e.target.closest("#notif-bell, #notif-dropdown")) closeNotifDropdown();
});

async function goToAssignment(subjectId, sectionId, assignmentId) {
  closeNotifDropdown();
  if ((await openSubject(subjectId)).stale) return;
  if ((await openSection(sectionId)).stale) return;
  await openAssignment(assignmentId);
}

async function goToLeaveRequests(subjectId, sectionId) {
  closeNotifDropdown();
  if ((await openSubject(subjectId)).stale) return;
  if ((await openSection(sectionId)).stale) return;
  await openEnrolled(sectionId);
  // Land on the first flagged student, not the top of a long roster.
  el("view-enrolled")?.querySelector("[data-decline-leave]")?.closest("tr")
    ?.scrollIntoView({ block: "center" });
}

// Clickable "N pending" / "N leave requests" badges (pendingBadge()/
// leaveBadge()). An assignment-row badge knows its assignment; a subject or
// section badge rolls up several, so pick the first matching entry from the
// bell's per-assignment / per-section notification list (same data, already
// owner-scoped) and go there. Pending lands with the Pending filter applied.
async function goToPendingFromBadge(target) {
  let [subjectId, sectionId, assignmentId] = target.split("|");
  if (!assignmentId) {
    await refreshNotifications();
    const hit = lastNotifications.submissions.find((s) =>
      s.subjectId === subjectId && (!sectionId || s.sectionId === sectionId));
    if (!hit) return;
    ({ sectionId, assignmentId } = hit);
  }
  el("submission-filter").value = "pending";
  if (state.subjectId === subjectId && state.sectionId === sectionId && drawnSectionId === sectionId) {
    await openAssignment(assignmentId);
  } else {
    await goToAssignment(subjectId, sectionId, assignmentId);
  }
}

async function goToLeaveFromBadge(target) {
  let [subjectId, sectionId] = target.split("|");
  if (!sectionId) {
    await refreshNotifications();
    const hit = lastNotifications.leaves.find((l) => l.subjectId === subjectId);
    if (!hit) return;
    sectionId = hit.sectionId;
  }
  await goToLeaveRequests(subjectId, sectionId);
}

// One delegated listener covers every badge, wherever/whenever it's rendered
// (subject grid, section cards drawn after their rollup resolves, assignment rows).
document.addEventListener("click", (e) => {
  const pending = e.target.closest("[data-goto-pending]");
  if (pending) { e.preventDefault(); goToPendingFromBadge(pending.dataset.gotoPending); return; }
  const leave = e.target.closest("[data-goto-leave-badge]");
  if (leave) { e.preventDefault(); goToLeaveFromBadge(leave.dataset.gotoLeaveBadge); }
});

// Names are already visible right on the dropdown row (unlike pending
// submissions/leave requests, nothing further is "resolved" by looking),
// so clicking a joins row is itself the read receipt - stamp seen:true on
// the way to Enrolled Students rather than requiring a separate dismiss.
async function goToNewJoins(subjectId, sectionId, enrollmentIds) {
  closeNotifDropdown();
  if ((await openSubject(subjectId)).stale) return;
  if ((await openSection(sectionId)).stale) return;
  await openEnrolled(sectionId);
  await Promise.all(enrollmentIds.map((id) => updateDoc(doc(db, "enrollments", id), { seen: true })));
  refreshNotifications();
}

// A student's display name is cached on every submission at submit time
// (not looked up live from their enrollment), so fixing a garbled Google
// name has to touch both: every enrollment AND every submission for that
// studentUID, or old submission cards/scores summaries would keep showing
// the stale name forever.
async function renameStudentEverywhere(studentUID, newName) {
  // The same Google account can be enrolled under two different teachers -
  // owner-scope this too, or fixing a garbled name under one teacher would
  // silently rewrite it in another teacher's classes as well.
  const [enrollSnap, subSnap] = await Promise.all([
    getDocs(ownerScopedQuery("enrollments", where("studentUID", "==", studentUID))),
    getDocs(ownerScopedQuery("submissions", where("studentUID", "==", studentUID))),
  ]);
  await Promise.all([
    ...enrollSnap.docs.filter((d) => ownedByViewAs(d.data())).map((d) => updateDoc(d.ref, { studentName: newName })),
    ...subSnap.docs.filter((d) => ownedByViewAs(d.data())).map((d) => updateDoc(d.ref, { studentName: newName })),
  ]);
}

// ---------- subjects ----------
// Powers the Home dashboard's "Not responding" overview - unlike the
// Records grid (one section at a time, keyed off a manually-set roster)
// this scans every non-archived subject/section the teacher owns and
// flags real enrollments (not a roster or master list) with at least one
// missing submission, so it works even for sections with no roster or
// master list set up at all.
async function getEnrollmentNotRespondingOverview() {
  // Fetch each collection ONCE and compute the overview in memory, instead of
  // the previous per-subject/per-section/per-assignment query fan-out (which
  // fired a submissions query per assignment - an N+1 that ran on every
  // Master-Lists open). subjects/sections/assignments come warm from the
  // landing's read cache; only the two "all" scans (enrollments, submissions)
  // are new. cachedOwnerDocs already scopes every fetch to the viewed owner.
  const [subjSnap, sectSnapAll, assignSnapAll, enrollSnapAll, subSnapAll] = await Promise.all([
    cachedOwnerDocs("subjects", "subjects"),
    cachedOwnerDocs("sections", "sections"),
    cachedOwnerDocs("assignments", "assignments"),
    cachedOwnerDocs("enr:all", "enrollments"),
    cachedOwnerDocs("subs:all", "submissions"),
  ]);

  const subjects = subjSnap.docs
    .map((d) => ({ ...d.data(), id: d.id }))
    .filter((s) => ownedByViewAs(s) && !s.archived);

  // sectionId -> [section], subjectId keyed; assignmentId/section maps; and
  // assignmentId -> Set<studentUID> of who has submitted it (owned subs only).
  const sectionsBySubject = new Map();
  sectSnapAll.docs.filter((d) => ownedByViewAs(d.data())).forEach((d) => {
    const s = { ...d.data(), id: d.id };
    if (!sectionsBySubject.has(s.subjectId)) sectionsBySubject.set(s.subjectId, []);
    sectionsBySubject.get(s.subjectId).push(s);
  });
  const assignmentsBySection = new Map();
  assignSnapAll.docs.filter((d) => ownedByViewAs(d.data())).forEach((d) => {
    const a = { ...d.data(), id: d.id };
    if (!assignmentsBySection.has(a.sectionId)) assignmentsBySection.set(a.sectionId, []);
    assignmentsBySection.get(a.sectionId).push(a);
  });
  const enrollmentsBySection = new Map();
  enrollSnapAll.docs.filter((d) => ownedByViewAs(d.data())).forEach((d) => {
    const e = d.data();
    if (!enrollmentsBySection.has(e.sectionId)) enrollmentsBySection.set(e.sectionId, []);
    enrollmentsBySection.get(e.sectionId).push(e);
  });
  const subUIDsByAssignment = new Map();
  subSnapAll.docs.forEach((d) => {
    const sub = d.data();
    if (!ownedByViewAs(sub)) return;
    if (!subUIDsByAssignment.has(sub.assignmentId)) subUIDsByAssignment.set(sub.assignmentId, new Set());
    subUIDsByAssignment.get(sub.assignmentId).add(sub.studentUID);
  });

  const subjectResults = subjects.map((subject) => {
    const sections = sectionsBySubject.get(subject.id) || [];

    const sectionResults = sections.map((section) => {
      const assignments = assignmentsBySection.get(section.id) || [];
      if (assignments.length === 0) return null; // nothing posted yet, nothing to be missing
      const enrollments = enrollmentsBySection.get(section.id) || [];

      const writtenIds = new Set(assignments.filter((a) => a.component === "written").map((a) => a.id));
      const performanceIds = new Set(assignments.filter((a) => a.component === "performance").map((a) => a.id));

      // studentUID -> Set of assignmentIds they submitted, within this section.
      const submittedByStudent = new Map();
      for (const a of assignments) {
        const uids = subUIDsByAssignment.get(a.id);
        if (!uids) continue;
        uids.forEach((uid) => {
          if (!submittedByStudent.has(uid)) submittedByStudent.set(uid, new Set());
          submittedByStudent.get(uid).add(a.id);
        });
      }

      const rows = enrollments
        .map((e) => {
          const submitted = submittedByStudent.get(e.studentUID) || new Set();
          const writtenMissing = [...writtenIds].filter((id) => !submitted.has(id)).length;
          const performanceMissing = [...performanceIds].filter((id) => !submitted.has(id)).length;
          return {
            name: e.studentName,
            email: e.studentEmail || "",
            writtenMissing,
            writtenTotal: writtenIds.size,
            writtenDone: writtenIds.size - writtenMissing,
            performanceMissing,
            performanceTotal: performanceIds.size,
            performanceDone: performanceIds.size - performanceMissing,
          };
        })
        .filter((r) => r.writtenMissing > 0 || r.performanceMissing > 0)
        .sort((a, b) => (b.writtenMissing + b.performanceMissing) - (a.writtenMissing + a.performanceMissing));

      // Class-wide completion for the progress bar: every submission that's
      // in, over every submission expected (enrolled students x graded
      // assignments). Counts the caught-up students too, unlike `rows`
      // (which lists only those still behind).
      const expectedCount = enrollments.length * (writtenIds.size + performanceIds.size);
      let submittedCount = 0;
      enrollments.forEach((e) => {
        const submitted = submittedByStudent.get(e.studentUID) || new Set();
        writtenIds.forEach((id) => { if (submitted.has(id)) submittedCount++; });
        performanceIds.forEach((id) => { if (submitted.has(id)) submittedCount++; });
      });

      return rows.length > 0 ? { sectionId: section.id, sectionName: section.sectionName, rows, enrolledTotal: enrollments.length, submittedCount, expectedCount } : null;
    });

    const filteredSections = sectionResults.filter(Boolean);
    return filteredSections.length > 0 ? { subjectId: subject.id, subjectName: subject.name, sections: filteredSections } : null;
  });

  return subjectResults.filter(Boolean);
}

function renderNotRespondingOverview(data) {
  if (data.length === 0) return '<p class="muted">No missing activity across your classes.</p>';
  return data.map((subj) => `
    <div style="margin-bottom:1rem;">
      <strong>${escAttr(subj.subjectName)}</strong>
      ${subj.sections.map((sec) => {
        const pct = sec.expectedCount ? Math.floor((sec.submittedCount / sec.expectedCount) * 100) : 0;
        return `
        <div style="margin-top:0.5rem;">
          <span class="muted">${escAttr(sec.sectionName)} — ${sec.rows.length} behind of ${sec.enrolledTotal} enrolled</span>
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%;"></div></div>
          <div class="muted" style="font-size:0.85em;">${sec.submittedCount}/${sec.expectedCount} submissions in — ${pct}% complete. Table numbers show submitted / total per student.</div>
          <table class="records-grid"><thead><tr><th>Name</th><th>Email</th><th>Written</th><th>Performance</th></tr></thead><tbody>
            ${sec.rows.map((r) => `<tr><td>${escAttr(r.name || "")}</td><td>${escAttr(r.email || "")}</td><td>${r.writtenDone}/${r.writtenTotal}</td><td>${r.performanceDone}/${r.performanceTotal}</td></tr>`).join("")}
          </tbody></table>
        </div>`;
      }).join("")}
    </div>`).join("");
}

// The teacher's chosen "current term" lives in settings/{ownerEmail} as
// { currentSchoolYear, currentTerm }. Read best-effort: a missing doc or a read
// error yields null, and callers then show ALL terms (never hide by surprise).
// Needs the settings rules deployed; until then the get simply returns null and
// the grid behaves exactly as before.
async function getCurrentTermSetting() {
  try {
    const snap = await getDoc(doc(db, "settings", state.viewAsEmail));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    console.error("current-term setting read failed (showing all terms):", err);
    return null;
  }
}

// The site-wide term a super admin can set (settings/all-teachers). When present
// it overrides every teacher's own setting for students (see js/student.js's
// getHiddenSectionIds) and drives this grid's filter too, so the admin's own
// view matches what students get. Best-effort: null on miss/error.
async function getGlobalTermSetting() {
  try {
    const snap = await getDoc(doc(db, "settings", "all-teachers"));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    console.error("global current-term read failed:", err);
    return null;
  }
}

// The super admin's own current term (settings/{ADMIN_EMAIL}) is the
// SCHOOL-WIDE term: it wins over every teacher's own setting for students (see
// js/student.js's getHiddenSectionIds), so each grid mirrors it too. Best-effort.
async function getAdminTermSetting() {
  try {
    const snap = await getDoc(doc(db, "settings", ADMIN_EMAIL));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    console.error("admin current-term read failed:", err);
    return null;
  }
}

// Term labels are free text on older subjects ("2", "Term 2") and SY may use an
// en dash or spaces - compare normalized forms (same helpers as js/student.js).
function termIsSet(t) { return !!(t && t.currentSchoolYear && t.currentTerm); }

// Reflect the current setting in the header label + prefill the setter inputs.
// globalActive: the effective setting comes from the site-wide admin override,
// so the label says so and the admin's "apply to all teachers" box is pre-ticked.
function syncCurrentTermUI(setting, globalActive = false, adminWide = false) {
  const label = el("current-term-label");
  if (!label) return;
  const globalBox = el("current-term-global");
  if (globalBox) globalBox.checked = globalActive;
  if (setting && setting.currentSchoolYear && setting.currentTerm) {
    label.textContent = `SY ${setting.currentSchoolYear} · Term ${setting.currentTerm}${globalActive || adminWide ? " (school-wide, set by admin)" : ""}`;
    if (!el("current-term-year").value) el("current-term-year").value = setting.currentSchoolYear;
    el("current-term-term").value = String(setting.currentTerm);
  } else {
    label.textContent = "not set (showing all terms)";
  }
}

// Make it obvious whether the term filter is actually doing anything for
// students. When it's ON, confirm what they see and how many other-term classes
// are hidden from them. When it's OFF but this teacher's classes span more than
// one term, warn loudly - that's the "why do students still see finished-term
// classes?" case (no current term set, or "all terms" chosen). One quiet term,
// or nothing to hide, shows no hint.
function renderTermFilterHint(filterByTerm, termSetting, termCount, hiddenByTerm) {
  const hint = el("term-filter-hint");
  if (!hint) return;
  if (filterByTerm && termSetting) {
    hint.style.cssText = "margin:0.5rem 0 0; color:var(--success-text);";
    hint.textContent = hiddenByTerm > 0
      ? `✓ Students see only SY ${termSetting.currentSchoolYear} · Term ${termSetting.currentTerm}. ${hiddenByTerm} other-term class${hiddenByTerm > 1 ? "es are" : " is"} hidden from them.`
      : `✓ Students see only SY ${termSetting.currentSchoolYear} · Term ${termSetting.currentTerm}. No other-term classes to hide.`;
  } else if (termCount > 1) {
    hint.style.cssText = "margin:0.5rem 0 0; padding:0.5rem 0.6rem; border-radius:6px; background:#fff3d6; color:#8a5a00;";
    hint.textContent = `⚠ Term filter is OFF — students see ALL ${termCount} terms. Set a current term below to hide finished ones.`;
  } else {
    hint.style.cssText = "margin:0;";
    hint.textContent = "";
  }
}

// Lists, by name, exactly which classes the active term filter hides from vs
// shows to students. Lets the teacher spot a mislabeled class and fix it with
// "Edit Year/Term". Renders nothing when the filter is off (the hint above
// already covers that case). Populates #term-preview (a plain div, so nested
// lists are valid, unlike the #term-filter-hint <p>).
function renderTermPreview(filterByTerm, hiddenNames, visibleNames, noTermNames = []) {
  const box = el("term-preview");
  if (!box) return;
  // The breakdown lives in a collapsible #term-preview-wrap (teacher.html); hide
  // the whole wrapper (summary included) when there's nothing to show, so an empty
  // "Which classes students can see" toggle never dangles with no content behind it.
  const wrap = el("term-preview-wrap");
  if (wrap) wrap.classList.toggle("hidden", !filterByTerm);
  if (!filterByTerm) { box.innerHTML = ""; return; }
  const nameList = (names) => names.length
    ? `<ul style="margin:0.2rem 0 0 1.1rem; padding:0;">${names.map((n) => `<li>${escAttr(n)}</li>`).join("")}</ul>`
    : `<span class="muted"> none</span>`;
  box.innerHTML = `
    <div style="margin-top:0.6rem; font-size:0.85rem;">
      <div><strong style="color:var(--success-text);">Visible to students (${visibleNames.length}):</strong>${nameList(visibleNames)}</div>
      <div style="margin-top:0.4rem;"><strong style="color:var(--destructive);">Hidden from students (${hiddenNames.length}):</strong>${nameList(hiddenNames)}</div>
      ${noTermNames.length ? `<div style="margin-top:0.4rem;"><strong style="color:var(--warning-text);">No term set — hidden from students (${noTermNames.length}):</strong>${nameList(noTermNames)}</div>` : ""}
      <p class="muted" style="margin:0.4rem 0 0;">Wrong bucket? Open the class and use <strong>Edit Year/Term</strong> to set its real school year &amp; term.</p>
    </div>`;
}

let subjectsRenderSeq = 0; // bumps per loadSubjects() so late badge rollups from an older render are dropped
async function loadSubjects() {
  // Every path back to the Home view calls this - reset the global search
  // box here too, so a stale query/result list from before navigating away
  // doesn't linger on screen until the teacher notices and clears it by hand.
  el("global-student-search").value = "";
  el("global-search-results").innerHTML = "";
  el("global-search-results").classList.add("hidden");
  searchRequestSeq++; // invalidate any in-flight search so it can't repopulate this after the fact
  const showArchived = el("toggle-archived").checked;
  // Current-term filter: the teacher explicitly sets which SY+term is active,
  // and the grid then defaults to showing only that term. Best-effort - with no
  // setting (or "Showing all terms" picked) we fall back to showing every term,
  // so nothing is ever hidden by surprise (backward-compatible on the live app).
  // Effective setting = the site-wide admin override if one exists, else this
  // teacher's own. The admin override is what students get (js/student.js), so
  // the grid mirrors it here too. globalActive drives the label/checkbox.
  // Order matches what students get: site-wide override, else the super admin's
  // own term (school-wide), else this teacher's own (only when admin set none).
  // Subjects are fetched in the same round trip as the three term docs (they
  // don't depend on each other) so the grid isn't waiting on two sequential waves.
  const [ownSetting, globalSetting, adminSetting, snap] = await Promise.all([
    getCurrentTermSetting(), getGlobalTermSetting(), getAdminTermSetting(),
    getDocs(ownerScopedQuery("subjects"))]);
  const globalActive = termIsSet(globalSetting);
  const adminWide = !globalActive && termIsSet(adminSetting);
  const termSetting = globalActive ? globalSetting : (adminWide ? adminSetting : ownSetting);
  syncCurrentTermUI(termSetting, globalActive, adminWide && !isSuperAdmin(currentUser.email));
  const filterByTerm = el("term-filter").value === "current"
    && !!(termSetting && termSetting.currentSchoolYear && termSetting.currentTerm);
  // The subject list must render even if the (non-essential) pending / leave
  // count badges can't load. Fetch subjects on their own; make the two badge
  // rollups best-effort - a denied or errored rollup query only drops the
  // badges, it never blanks the whole dashboard. (This is what used to make a
  // regular teacher's freshly-created subject silently not show: a failed bell
  // query rejected the shared Promise.all here before any subject rendered.)
  const shownSubjectIds = new Set(snap.docs
    .filter((d) => ownedByViewAs(d.data()) && subjectShown(d.data(), { showArchived, filterByTerm, termSetting }, normYear, normTerm))
    .map((d) => d.id));
  // Badge rollups start now but are NOT awaited: the grid draws first and each
  // badge slot fills in as its rollup resolves (same idea as loadSections()).
  const subjectsLoadId = ++subjectsRenderSeq;
  const badgeJobs = [
    ["pending", getPendingCounts().catch((err) => { console.error("pending-count rollup failed (badges only):", err); return { byAssignment: new Map(), bySection: new Map(), bySubject: new Map() }; }), (c, id) => pendingBadge(c.bySubject.get(id), id)],
    ["join", getJoinWaitingCounts().catch((err) => { console.error("join-waiting rollup failed (badges only):", err); return { bySection: new Map(), bySubject: new Map() }; }), (c, id) => joinWaitingBadge(c.bySubject.get(id))],
    ["missing", getMissingWorkCounts(shownSubjectIds).catch((err) => { console.error("missing-work rollup failed (badges only):", err); return { bySubject: new Map() }; }), (c, id) => missingWorkBadge(c.bySubject.get(id))],
    ["leave", getLeaveRequestCounts().catch((err) => { console.error("leave-count rollup failed (badges only):", err); return { bySection: new Map(), bySubject: new Map() }; }), (c, id) => leaveBadge(c.bySubject.get(id), id)],
  ];
  const list = el("subjects-list");
  list.innerHTML = "";
  const subjectNames = new Map(); // id -> name, for the delete-confirm prompt below
  // For the term-filter hint below: how many distinct (SY·term) buckets this
  // teacher's live (non-archived) subjects span, and how many the active filter
  // is hiding from students right now.
  const termsPresent = new Set();
  let hiddenByTerm = 0;
  // Which live classes the active term filter hides from / shows to students,
  // by name - so the teacher can eyeball whether every class landed in the
  // right bucket (a current class mistakenly tagged an old term, or an old
  // class with a blank term, jumps out here). Only meaningful when the filter
  // is on. Archived classes are excluded (they're hidden separately).
  const hiddenTermNames = [];
  const visibleTermNames = [];
  const noTermNames = [];
  snap.forEach((d) => {
    const s = d.data();
    if (!ownedByViewAs(s)) return; // admin's unfiltered subjects query includes every teacher's - narrow to mine/legacy
    subjectNames.set(d.id, s.name);
    if (!s.archived) termsPresent.add(`${s.schoolYear || "—"}·${s.term || "—"}`);
    const termMismatch = filterByTerm
      && (normYear(s.schoolYear) !== normYear(termSetting.currentSchoolYear)
          || normTerm(s.term) !== normTerm(termSetting.currentTerm));
    if (filterByTerm && !s.archived) {
      // A class with no SY/term is hidden from students under any active term -
      // list it separately so its teacher sees why and fixes it (Edit Year/Term).
      if (!String(s.schoolYear || "").trim() || !String(s.term || "").trim()) noTermNames.push(s.name);
      else (termMismatch ? hiddenTermNames : visibleTermNames).push(s.name);
    }
    if (s.archived && !showArchived) return;
    if (termMismatch) { hiddenByTerm++; return; }
    const row = document.createElement("div");
    row.className = "card";
    row.innerHTML = `
      <strong>${escAttr(s.name)}</strong>
      <span class="muted" id="year-term-${escAttr(d.id)}">(${escAttr(s.gradeLevel)} — SY ${escAttr(s.schoolYear || "—")} · Term ${escAttr(s.term || "—")})</span>
      <span data-subj-badge="pending:${escAttr(d.id)}"></span><span data-subj-badge="join:${escAttr(d.id)}"></span><span data-subj-badge="missing:${escAttr(d.id)}"></span><span data-subj-badge="leave:${escAttr(d.id)}"></span>
      ${s.archived ? '<span class="muted"> — archived</span>' : ""}
      <div id="year-term-edit-${escAttr(d.id)}"></div>
      <div style="margin-top:0.5rem;">
        <button data-open="${escAttr(d.id)}">Open</button>
        <button class="secondary" data-edit-year="${escAttr(d.id)}">Edit Year/Term</button>
        <button class="secondary" data-archive="${escAttr(d.id)}" data-value="${!s.archived}">
          ${s.archived ? "Unarchive" : "Archive"}
        </button>
        <button class="danger icon" data-delete-subject="${escAttr(d.id)}" title="Delete subject" aria-label="Delete subject">×</button>
      </div>`;
    list.appendChild(row);
  });
  renderTermFilterHint(filterByTerm, termSetting, termsPresent.size, hiddenByTerm);
  renderTermPreview(filterByTerm, hiddenTermNames, visibleTermNames, noTermNames);
  // Fill each badge slot when its rollup resolves; a newer loadSubjects() call
  // (or a failed rollup, which yields empty maps) just leaves the slots empty.
  badgeJobs.forEach(([kind, job, render]) => job.then((c) => {
    if (subjectsLoadId !== subjectsRenderSeq) return; // grid was re-rendered since
    list.querySelectorAll(`[data-subj-badge^="${kind}:"]`).forEach((slot) => {
      slot.innerHTML = render(c, slot.dataset.subjBadge.slice(kind.length + 1));
    });
  }));
  list.querySelectorAll("[data-open]").forEach((b) =>
    b.addEventListener("click", () => openSubject(b.dataset.open)));
  list.querySelectorAll("[data-edit-year]").forEach((b) =>
    b.addEventListener("click", () => editSubjectYearTerm(b.dataset.editYear)));
  list.querySelectorAll("[data-archive]").forEach((b) =>
    b.addEventListener("click", async () => {
      const archiving = b.dataset.value === "true";
      await updateDoc(doc(db, "subjects", b.dataset.archive), { archived: archiving });
      invalidateStructure(); // cached names/headcounts changed
      toast(archiving ? "Archived." : "Unarchived.");
      loadSubjects();
    }));
  list.querySelectorAll("[data-delete-subject]").forEach((b) =>
    b.addEventListener("click", async () => {
      const ok = confirmByTyping(
        "Delete this subject? This also deletes every section, assignment, submission, and enrollment under it. If you just want it out of the way but might need it later, use Archive instead.",
        subjectNames.get(b.dataset.deleteSubject) || ""
      );
      if (!ok) return;
      const done = await runGuarded(b, "Couldn't delete the subject. Some of it may already be deleted. Please try again.",
        () => cascadeDeleteSubject(b.dataset.deleteSubject));
      if (!done) return;
      invalidateStructure(); // cached names/headcounts changed
      toast("Deleted.");
      loadSubjects();
    }));
}

async function editSubjectYearTerm(subjectId) {
  const s = (await getDoc(doc(db, "subjects", subjectId))).data();
  const container = el(`year-term-edit-${subjectId}`);
  container.innerHTML = `
    <label>School Year</label>
    <input id="edit-year-${escAttr(subjectId)}" value="${escAttr(s.schoolYear || "")}" placeholder="e.g. 2026-2027" />
    <label>Term</label>
    <select id="edit-term-${escAttr(subjectId)}">
      <option value="1" ${s.term === "1" ? "selected" : ""}>Term 1</option>
      <option value="2" ${s.term === "2" ? "selected" : ""}>Term 2</option>
      <option value="3" ${s.term === "3" ? "selected" : ""}>Term 3</option>
    </select>
    <button data-save-year="${escAttr(subjectId)}">Save</button>`;

  container.querySelector("[data-save-year]").addEventListener("click", async () => {
    await updateDoc(doc(db, "subjects", subjectId), {
      schoolYear: el(`edit-year-${subjectId}`).value.trim(),
      term: el(`edit-term-${subjectId}`).value,
    });
    invalidateStructure(); // cached names/headcounts changed
    toast("Saved.");
    loadSubjects();
  });
}

const addSubjectOnce = singleFlight(async (e) => {
  await addDoc(collection(db, "subjects"), {
    name: el("subject-name").value.trim(),
    gradeLevel: el("subject-grade").value.trim(),
    schoolYear: el("subject-year").value.trim(),
    term: el("subject-term").value,
    archived: false,
    ownerEmail: state.viewAsEmail,
    ownerName: currentUser.displayName || currentUser.email,
  });
  invalidateStructure(); // cached names/headcounts changed
  toast("Subject added.");
  e.target.reset();
  loadSubjects();
});
el("add-subject-form").addEventListener("submit", (e) => {
  e.preventDefault(); // must run for every submit, even ignored ones
  addSubjectOnce(e);
});
el("toggle-archived").addEventListener("change", loadSubjects);
el("term-filter").addEventListener("change", loadSubjects);
el("set-current-term").addEventListener("click", async () => {
  const currentSchoolYear = el("current-term-year").value.trim();
  const currentTerm = el("current-term-term").value;
  if (!currentSchoolYear) { alert("Enter the school year first (e.g. 2026-2027)."); return; }
  // Super-admin-only: the "apply to all teachers" box writes a site-wide
  // settings/all-teachers that overrides every teacher's own term for students.
  // Unchecking it (as admin) clears that global doc, falling students back to
  // per-teacher settings. The checkbox is hidden for regular teachers, so this
  // is always false for them.
  const applyGlobal = isSuperAdmin(currentUser.email) && el("current-term-global").checked;
  try {
    // setDoc(merge) creates or updates settings/{ownerEmail}. Requires the
    // settings rules to be deployed; until then this write is denied and we
    // surface a friendly message rather than silently failing.
    await setDoc(doc(db, "settings", state.viewAsEmail),
      { currentSchoolYear, currentTerm, ownerEmail: state.viewAsEmail }, { merge: true });
    if (isSuperAdmin(currentUser.email)) {
      if (applyGlobal) {
        await setDoc(doc(db, "settings", "all-teachers"),
          { currentSchoolYear, currentTerm, ownerEmail: state.viewAsEmail }, { merge: true });
      } else {
        // Admin turned global off (or left it off): clear any existing override.
        // deleteDoc on a missing doc is a harmless no-op.
        await deleteDoc(doc(db, "settings", "all-teachers"));
      }
    }
  } catch (err) {
    alert("Couldn't save the current term: " + friendlyError(err));
    return;
  }
  el("term-filter").value = "current";
  alert(applyGlobal || state.viewAsEmail === ADMIN_EMAIL
    ? `Set. Students site-wide now see only SY ${currentSchoolYear} · Term ${currentTerm}.`
    : "Current term saved. (If the admin has set a school-wide term, that one applies to students.)");
  loadSubjects();
});

// Finds anything the teacher owns matching the typed text - subjects,
// sections, assignments, and student activity (submissions) - from the
// Home dashboard, grouped into suggestion-style rows (same look as the
// notification bell's dropdown, see renderNotifDropdown() above). Each
// keystroke fires its own async lookup, and a slower older request can
// resolve after a faster newer one - searchRequestSeq lets a stale response
// recognize it's been superseded and skip rendering instead of clobbering
// the current query's results.
let searchRequestSeq = 0;
const SEARCH_GROUP_LIMIT = 8; // suggestion-style - not a full results page
// Search corpus, fetched ONCE and reused for every keystroke until the next
// refresh/mutation (invalidateReadCache() clears it). It used to re-download
// all subjects/sections/assignments/submissions on every character typed -
// and submissions carry base64 photo pages, so each keystroke pulled
// megabytes (for the super admin, every teacher's). Keyed by viewAsEmail so
// switching "View as" never serves another teacher's corpus. A failed fetch
// is evicted so the next keystroke retries.
let searchCorpus = null; // { key, promise }
function getSearchCorpus() {
  const key = state.viewAsEmail;
  if (searchCorpus && searchCorpus.key === key) return searchCorpus.promise;
  const promise = Promise.all([
    getDocs(ownerScopedQuery("subjects")),
    getDocs(ownerScopedQuery("sections")),
    getDocs(ownerScopedQuery("assignments")),
    getDocs(ownerScopedQuery("submissions")),
  ]);
  promise.catch(() => { if (searchCorpus?.promise === promise) searchCorpus = null; });
  searchCorpus = { key, promise };
  return promise;
}

async function searchGlobally() {
  const queryText = el("global-student-search").value;
  const results = el("global-search-results");
  const requestId = ++searchRequestSeq;
  if (!queryText.trim()) {
    results.innerHTML = "";
    results.classList.add("hidden");
    return;
  }
  results.classList.remove("hidden");
  positionDropdown(el("global-student-search"), results, true);

  let subjectsSnap, sectionsSnap, assignmentsSnap, submissionsSnap;
  try {
    [subjectsSnap, sectionsSnap, assignmentsSnap, submissionsSnap] = await getSearchCorpus();
  } catch (err) {
    console.error("search read failed:", err);
    if (requestId === searchRequestSeq) results.innerHTML = `<p class="muted" style="padding:0.5rem 0.75rem;">Search couldn't load — try again.</p>`;
    return;
  }
  if (requestId !== searchRequestSeq) return;

  const subjects = subjectsSnap.docs.map((d) => ({ ...d.data(), id: d.id })).filter(ownedByViewAs);
  const sections = sectionsSnap.docs.map((d) => ({ ...d.data(), id: d.id })).filter(ownedByViewAs);
  const assignments = assignmentsSnap.docs.map((d) => ({ ...d.data(), id: d.id })).filter(ownedByViewAs);
  const submissions = submissionsSnap.docs.map((d) => ({ ...d.data(), id: d.id })).filter(ownedByViewAs);

  const subjectsById = new Map(subjects.map((s) => [s.id, s]));
  const sectionsById = new Map(sections.map((s) => [s.id, s]));
  const assignmentsById = new Map(assignments.map((a) => [a.id, a]));

  const matchedSubjects = subjects.filter((s) => matchesNameSearch(s.name, queryText)).slice(0, SEARCH_GROUP_LIMIT);
  const matchedSections = sections.filter((s) => matchesNameSearch(s.sectionName, queryText)).slice(0, SEARCH_GROUP_LIMIT);
  const matchedAssignments = assignments.filter((a) => matchesNameSearch(a.title, queryText)).slice(0, SEARCH_GROUP_LIMIT);
  const matchedStudents = submissions.filter((s) => matchesNameSearch(s.studentName, queryText)).slice(0, SEARCH_GROUP_LIMIT);

  if (!matchedSubjects.length && !matchedSections.length && !matchedAssignments.length && !matchedStudents.length) {
    results.innerHTML = `<p class="muted" style="padding:0.5rem 0.75rem;">No matches.</p>`;
    return;
  }

  const subjectRows = matchedSubjects.map((s) => `
    <button class="notif-item" data-jump-subject="${escAttr(s.id)}">${escAttr(s.name)}</button>`).join("");
  const sectionRows = matchedSections.map((sec) => {
    const subj = subjectsById.get(sec.subjectId) || {};
    return `
      <button class="notif-item" data-jump-section="${escAttr(sec.subjectId || "")}|${escAttr(sec.id)}">
        ${escAttr(sec.sectionName)} <span class="muted">(${escAttr(subj.name || "—")})</span>
      </button>`;
  }).join("");
  const assignmentRows = matchedAssignments.map((a) => {
    const sec = sectionsById.get(a.sectionId) || {};
    const subj = subjectsById.get(sec.subjectId) || {};
    return `
      <button class="notif-item" data-jump-assignment-only="${escAttr(sec.subjectId || "")}|${escAttr(a.sectionId || "")}|${escAttr(a.id)}">
        ${escAttr(a.title)} <span class="muted">(${escAttr(subj.name || "—")} &rsaquo; ${escAttr(sec.sectionName || "—")})</span>
      </button>`;
  }).join("");
  const studentRows = matchedStudents.map((m) => {
    const a = assignmentsById.get(m.assignmentId) || {};
    const sec = sectionsById.get(a.sectionId) || {};
    const subj = subjectsById.get(sec.subjectId) || {};
    return `
      <button class="notif-item" data-jump-student="${escAttr(sec.subjectId || "")}|${escAttr(a.sectionId || "")}|${escAttr(m.assignmentId)}">
        ${escAttr(displayStudentName(m.studentName))} <span class="status-${escAttr(m.status)}">— ${escAttr(m.status)}</span>
        <div class="muted">${escAttr(subj.name || "—")} &rsaquo; ${escAttr(sec.sectionName || "—")} &rsaquo; ${escAttr(a.title || "—")}</div>
      </button>`;
  }).join("");

  results.innerHTML =
    (matchedSubjects.length ? `<div class="notif-group-label">Subjects</div>${subjectRows}` : "") +
    (matchedSections.length ? `<div class="notif-group-label">Sections</div>${sectionRows}` : "") +
    (matchedAssignments.length ? `<div class="notif-group-label">Assignments</div>${assignmentRows}` : "") +
    (matchedStudents.length ? `<div class="notif-group-label">Students</div>${studentRows}` : "");

  results.querySelectorAll("[data-jump-subject]").forEach((b) =>
    b.addEventListener("click", () => openSubject(b.dataset.jumpSubject)));

  results.querySelectorAll("[data-jump-section]").forEach((b) =>
    b.addEventListener("click", async () => {
      const [subjectId, sectionId] = b.dataset.jumpSection.split("|");
      if (!subjectId) { alert("Can't open this - its subject was deleted."); return; }
      if ((await openSubject(subjectId)).stale) return;
      await openSection(sectionId);
    }));

  results.querySelectorAll("[data-jump-assignment-only]").forEach((b) =>
    b.addEventListener("click", async () => {
      const [subjectId, sectionId, assignmentId] = b.dataset.jumpAssignmentOnly.split("|");
      if (!subjectId || !sectionId) { alert("Can't open this - its section or subject was deleted."); return; }
      await goToAssignment(subjectId, sectionId, assignmentId);
    }));

  results.querySelectorAll("[data-jump-student]").forEach((b) =>
    b.addEventListener("click", async () => {
      const [subjectId, sectionId, assignmentId] = b.dataset.jumpStudent.split("|");
      if (!subjectId || !sectionId) { alert("Can't open this - its section or subject was deleted."); return; }
      if ((await openSubject(subjectId)).stale) return;
      if ((await openSection(sectionId)).stale) return;
      highlightStudentName = queryText;
      await openAssignment(assignmentId);
    }));
}
// Debounced: wait for a short typing pause before searching, so a burst of
// keystrokes runs one search instead of one per character.
let searchDebounce = null;
el("global-student-search").addEventListener("input", () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(searchGlobally, 250);
});

// ---------- sections ----------
// Bumped by every view switch and every open below. An open that finds it moved
// on after a database read stops: the teacher has gone somewhere else.
let navSeq = 0;
// What a chain of opens (subject, section, assignment) gets back to stop on.
const superseded = () => ({ stale: true, done: Promise.resolve() });
// The section and the assignment whose contents are on screen.
let drawnSectionId = null;
let drawnSubsId = null;

async function openSubject(subjectId) {
  const seq = ++navSeq;
  state.subjectId = subjectId;
  state.sectionId = null;
  state.assignmentId = null;
  const subject = (await getDoc(doc(db, "subjects", subjectId))).data();
  if (seq !== navSeq) return superseded();
  state.subjectName = subject.name;
  state.subjectOwnerName = subject.ownerName || "—";
  state.subjectTerm = subject.term || "";
  state.subjectYear = subject.schoolYear || "";
  el("subject-view-name").textContent = `${subject.name} (${subject.gradeLevel || "—"} — SY ${subject.schoolYear || "—"} · Term ${subject.term || "—"})`;
  show("view-subject");
  return { done: loadSections() };
}

async function loadSections() {
  // Must be owner-scoped (ownerScopedQuery adds where("ownerEmail","==",me) for
  // a granted teacher): the sections `list` rule in firestore.rules denies any
  // non-super-admin list query that isn't filtered by ownerEmail, so a plain
  // subjectId-only query returned permission-denied for granted teachers and
  // their sections silently never appeared. Same fix as subjects/submissions/
  // enrollments; sections had been missed. Admin path stays unfiltered.
  const list = el("sections-list");
  list.innerHTML = '<p class="muted">Loading sections…</p>';
  // Render the section list off the sections query ALONE, then fill the
  // pending/leave badges in asynchronously. Previously this awaited the two
  // account-wide count rollups (all assignments + all pending submissions +
  // leave enrollments) before drawing a single section, so entering a subject
  // sat on a blank screen for the whole round-trip - worst on mobile/LTE. The
  // badges are a non-essential nicety, so they must never gate the list.
  const q = ownerScopedQuery("sections", where("subjectId", "==", state.subjectId));
  // The sections query is the only thing gating removal of "Loading sections…".
  // On a slow/offline phone Firestore's SDK retries indefinitely, so without a
  // timeout this could hang forever and leave the placeholder stuck on screen
  // (reported in the field). Race it against a timeout and, on any failure,
  // show a Try-again button instead of a permanent spinner.
  let snap;
  try {
    snap = await withTimeout(getDocs(q), 15000, "Loading sections timed out");
  } catch (err) {
    console.error("sections load failed:", err);
    list.innerHTML = `<p class="muted">Couldn't load sections — check your connection.</p>`;
    const retry = document.createElement("button");
    retry.className = "secondary";
    retry.textContent = "Try again";
    retry.addEventListener("click", () => loadSections());
    list.appendChild(retry);
    return err; // restoreNavState() reports it
  }
  // Join codes are on the private records; without them the list still shows.
  const privates = await withTimeout(sectionPrivates(), 15000).catch((err) => {
    console.error("join codes load failed:", err);
    return new Map();
  });
  list.innerHTML = "";
  const sectionNames = new Map(); // id -> name, for the delete-confirm prompt below
  snap.forEach((d) => {
    const s = mergeSection(d.data(), privates.get(d.id));
    sectionNames.set(d.id, s.sectionName);
    const row = document.createElement("div");
    row.className = "card";
    row.innerHTML = `
      <strong id="section-name-${escAttr(d.id)}">${escAttr(s.sectionName)}</strong>
      <span class="muted"> — join code: <code>${escAttr(s.joinCode)}</code></span>
      <span data-pending-badge="${escAttr(d.id)}"></span>
      <span data-leave-badge="${escAttr(d.id)}"></span>
      <div id="section-edit-${escAttr(d.id)}"></div>
      <div style="margin-top:0.5rem;">
        <button data-open="${escAttr(d.id)}">Open</button>
        <button class="secondary" data-edit-section="${escAttr(d.id)}">Edit name</button>
        <button class="danger icon" data-delete-section="${escAttr(d.id)}" title="Delete section" aria-label="Delete section">×</button>
      </div>`;
    list.appendChild(row);
  });
  // Badges: best-effort, drawn once the rollups resolve. A failure only leaves
  // the badges off - the section list itself is already on screen.
  Promise.all([getPendingCounts(), getLeaveRequestCounts()])
    .then(([counts, leaveCounts]) => {
      snap.forEach((d) => {
        const p = list.querySelector(`[data-pending-badge="${d.id}"]`);
        if (p) p.innerHTML = pendingBadge(counts.bySection.get(d.id), `${state.subjectId}|${d.id}`);
        const lv = list.querySelector(`[data-leave-badge="${d.id}"]`);
        if (lv) lv.innerHTML = leaveBadge(leaveCounts.bySection.get(d.id), `${state.subjectId}|${d.id}`);
      });
    })
    .catch((err) => console.error("section badge rollup failed (badges only):", err));
  list.querySelectorAll("[data-open]").forEach((b) =>
    b.addEventListener("click", () => openSection(b.dataset.open)));
  list.querySelectorAll("[data-edit-section]").forEach((b) =>
    b.addEventListener("click", () => editSectionName(b.dataset.editSection)));
  list.querySelectorAll("[data-delete-section]").forEach((b) =>
    b.addEventListener("click", async () => {
      const ok = confirmByTyping(
        "Delete this section? This also deletes every assignment, submission, and enrollment under it.",
        sectionNames.get(b.dataset.deleteSection) || ""
      );
      if (!ok) return;
      const done = await runGuarded(b, "Couldn't delete the section. Some of it may already be deleted. Please try again.",
        () => cascadeDeleteSection(b.dataset.deleteSection));
      if (!done) return;
      invalidateStructure(); // cached names/headcounts changed
      toast("Deleted.");
      loadSections();
    }));
}

async function editSectionName(sectionId) {
  const s = (await getDoc(doc(db, "sections", sectionId))).data();
  const container = el(`section-edit-${sectionId}`);
  container.innerHTML = `
    <label>Section name</label>
    <input id="edit-section-name-${escAttr(sectionId)}" value="${escAttr(s.sectionName)}" />
    <button data-save-section="${escAttr(sectionId)}">Save</button>`;

  container.querySelector("[data-save-section]").addEventListener("click", async () => {
    const name = el(`edit-section-name-${sectionId}`).value.trim();
    if (!name) return;
    await updateDoc(doc(db, "sections", sectionId), { sectionName: name });
    invalidateStructure(); // cached names/headcounts changed
    toast("Saved.");
    loadSections();
  });
}

// Pick a join code not already taken by an existing joinCodes pointer doc.
// genJoinCode() has no uniqueness guarantee on its own, and the code is the
// joinCodes doc id, so a collision would make one section un-joinable.
async function genUniqueJoinCode() {
  for (let i = 0; i < 8; i++) {
    const code = genJoinCode();
    if (!(await getDoc(doc(db, "joinCodes", code))).exists()) return code;
  }
  // Astronomically unlikely after 8 tries; fall through with a longer code.
  return genJoinCode() + genJoinCode().slice(0, 2);
}

// Run an async write with the button disabled; on failure tell the teacher in
// plain words and restore the button (label too) instead of leaving it stuck.
// Returns true when fn finished without throwing.
async function runGuarded(btn, failMsg, fn) {
  const label = btn ? btn.textContent : "";
  if (btn) btn.disabled = true;
  try {
    await fn();
    return true;
  } catch (err) {
    console.error(failMsg, err);
    alert(failMsg + (err && err.message ? " (" + err.message + ")" : ""));
    return false;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
  }
}

el("add-section-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn && submitBtn.disabled) return; // double-click guard
  if (submitBtn) submitBtn.disabled = true;
  try {
  const joinCode = await genUniqueJoinCode();
  const ref = doc(collection(db, "sections"));
  const ownerEmail = state.viewAsEmail;
  // All or nothing: the class, its private record (code and class list) and
  // the pointer students join through.
  const batch = writeBatch(db);
  batch.set(ref, { subjectId: state.subjectId, sectionName: el("section-name").value.trim(), ownerEmail });
  batch.set(doc(db, "classPrivate", ref.id), { ownerEmail, joinCode, roster: [] });
  batch.set(doc(db, "joinCodes", joinCode), { sectionId: ref.id, ownerEmail, names: [] });
  await batch.commit();
  invalidateStructure(); // cached names/headcounts changed
  toast("Section added.");
  form.reset();
  loadSections();
  } catch (err) {
    alert("Couldn't add the section: " + (err && err.message ? err.message : "please try again."));
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

// One-time admin migration: create a joinCodes pointer for every EXISTING
// section (new sections self-register above). Run once after deploy, before
// locking sections read. Idempotent - safe to re-run. Admin only (button is in
// the admin-only Settings block); relies on isSuperAdmin reading all sections.
el("migrate-joincodes-btn").addEventListener("click", async () => {
  const btn = el("migrate-joincodes-btn");
  const msg = el("migrate-joincodes-message");
  btn.disabled = true;
  msg.textContent = "Migrating...";
  try {
    const [snap, privSnap] = await Promise.all([
      getDocs(collection(db, "sections")),
      getDocs(collection(db, "classPrivate")),
    ]);
    const privates = new Map(privSnap.docs.map((d) => [d.id, d.data()]));
    let created = 0, noCode = 0;
    const seen = new Map(); // joinCode -> sectionId, to catch shared-code collisions
    const collisions = [];
    for (const d of snap.docs) {
      const s = mergeSection(d.data(), privates.get(d.id));
      const code = s.joinCode;
      if (!code) { noCode++; continue; }
      if (seen.has(code) && seen.get(code) !== d.id) { collisions.push(code); continue; }
      seen.set(code, d.id);
      await setDoc(doc(db, "joinCodes", code), { sectionId: d.id, ownerEmail: s.ownerEmail || ADMIN_EMAIL, names: rosterNames(s.roster) });
      created++;
    }
    msg.textContent = `Done. ${created} join code(s) migrated`
      + (noCode ? `, ${noCode} section(s) had no code` : "")
      + (collisions.length
          ? `. COLLISIONS - these codes are shared by 2+ sections and need a manual code change: ${collisions.join(", ")}`
          : ". No collisions.");
  } catch (err) {
    msg.textContent = "Migration failed: " + err.message;
  } finally {
    btn.disabled = false;
  }
});

// ---------- enrolled students (subject-wide, all its sections) ----------
// onlySectionId scopes the list to one section (called from view-section);
// omitted, it's subject-wide across all that subject's sections (called
// from view-subject) - same table either way, just a different source query
// and back-button target.
let enrolledBackView = "view-subject";
let enrolledSectionId = null; // set below when this is a single-section view - lets #build-master-list-btn know what to build from
async function openEnrolled(onlySectionId) {
  let sectionMap, titleText, sectionData;
  // sectionId -> roster ([{name, gender}]), used below to arrange the list
  // in Class Record order (MALE block, then FEMALE block).
  let rosterMap;
  if (onlySectionId) {
    sectionData = await loadSection(onlySectionId);
    sectionMap = new Map([[onlySectionId, sectionData.sectionName]]);
    rosterMap = new Map([[onlySectionId, sectionData.roster || []]]);
    titleText = sectionData.sectionName;
    enrolledBackView = "view-section";
  } else {
    const [sectionsSnap, privates] = await Promise.all([
      getDocs(ownerScopedQuery("sections", where("subjectId", "==", state.subjectId))),
      sectionPrivates(),
    ]);
    sectionMap = new Map(sectionsSnap.docs.map((d) => [d.id, d.data().sectionName]));
    rosterMap = new Map(sectionsSnap.docs.map((d) => [d.id, mergeSection(d.data(), privates.get(d.id)).roster]));
    titleText = el("subject-view-name").textContent;
    enrolledBackView = "view-subject";
  }
  enrolledSectionId = onlySectionId || null;
  el("build-master-list-btn").classList.toggle("hidden", !onlySectionId);
  el("build-master-list-message").textContent = "";
  el("enrolled-view-name").textContent = titleText;
  const sectionIds = [...sectionMap.keys()];

  const list = el("enrolled-list");
  if (sectionIds.length === 0) {
    list.innerHTML = '<p class="muted">No sections yet.</p>';
    show("view-enrolled");
    return;
  }

  // Firestore 'in' queries cap at 30 values - chunk so no section is dropped.
  const enrollChunks = [];
  for (let i = 0; i < sectionIds.length; i += 30) enrollChunks.push(sectionIds.slice(i, i + 30));
  const enrollSnaps = await Promise.all(enrollChunks.map((ids) =>
    getDocs(ownerScopedQuery("enrollments", where("sectionId", "in", ids)))));
  const rows = enrollSnaps.flatMap((snap) => snap.docs)
    .filter((d) => ownedByViewAs(d.data()))
    .map((d) => ({ ...d.data(), id: d.id }))
    .sort((a, b) =>
      (sectionMap.get(a.sectionId) || "").localeCompare(sectionMap.get(b.sectionId) || "")
      || a.studentName.localeCompare(b.studentName));

  let masterListNote = "";
  let masterListLinkControl = "";
  if (onlySectionId) {
    const syncResult = await syncEnrolleesToMasterList(sectionData, rows);
    if (syncResult && syncResult.synced > 0) {
      masterListNote = `<p class="muted">Synced ${syncResult.synced} new student${syncResult.synced === 1 ? "" : "s"} to master list "${escAttr(syncResult.listName)}".</p>`;
    }
    const lists = await getMasterLists();
    masterListLinkControl = `
      <div class="card">
        <label>Linked master list</label>
        <select id="master-list-link-select">
          <option value="">— None (unlinked) —</option>
          ${lists.map((l) => `<option value="${escAttr(l.id)}" ${l.id === sectionData.masterListId ? "selected" : ""}>${escAttr(l.name)}</option>`).join("")}
        </select>
        <p class="muted">Students who join this section are added to the linked list automatically. Change or clear it here anytime.</p>
        ${masterListNote}
      </div>`;
  }

  // Open a read-only preview of what this student sees on their own dashboard
  // (js/student.js's ?asStudentUID= view). Available to any teacher now, not
  // just the super admin - a regular teacher's preview is owner-scoped to
  // their own classes (asOwner below), which firestore.rules allows.
  const canViewAsStudent = !!currentUser;
  const renderEnrolledRow = (r, n) => { const pending = r.status === "pending"; return `<tr><td>${n}</td><td id="enroll-name-${escAttr(r.id)}">${escAttr(displayStudentName(r.studentName))}${pending ? ' <span class="status-pending">(pending approval)</span>' : ""}${r.leaveRequested ? ' <span class="status-pending">(leave requested)</span>' : ""}</td><td>${escAttr(r.studentEmail || "")}</td><td>${escAttr(sectionMap.get(r.sectionId) || "")}</td><td>
          <button class="secondary" data-edit-enrollment="${escAttr(r.id)}" data-uid="${escAttr(r.studentUID)}" data-raw="${escAttr(r.studentName || "")}">Edit name</button>
          ${pending ? `<button data-approve-enrollment="${escAttr(r.id)}" title="Approve this student's join request">Approve</button>` : ""}
          ${canViewAsStudent ? `<button class="secondary" data-view-as="${escAttr(r.studentUID)}" data-vemail="${escAttr(r.studentEmail || "")}" data-vname="${escAttr(r.studentName || "")}" title="Open this student's page (read-only)">View as</button>` : ""}
          ${r.leaveRequested && !pending ? `<button class="secondary" data-decline-leave="${escAttr(r.id)}" title="Keep this student in the class and clear their leave request">Keep in class</button>` : ""}
          <button class="danger icon" data-remove-enrollment="${escAttr(r.id)}" data-leave-requested="${!!r.leaveRequested}" title="${pending ? "Reject join request" : "Remove"}" aria-label="Remove enrollment">×</button>
        </td></tr>`; };

  // Arrange like the real Class Record: per section, a MALE block then a
  // FEMALE block, each in roster order and numbered from 1. Gender comes from
  // the section's roster (Set Roster), matched by the same fuzzy name test as
  // the Records grid. Students not on the roster land in a last block so no
  // one disappears. A section whose roster has no gender data renders flat
  // and alphabetical, same as before.
  const bodyRows = [];
  const multiSection = sectionMap.size > 1;
  let flatCount = 0;
  const ungenderedSections = [];
  for (const sectionId of [...new Set(rows.map((r) => r.sectionId))]) {
    const sectionRows = rows.filter((r) => r.sectionId === sectionId);
    const roster = (rosterMap.get(sectionId) || []).map((r) =>
      typeof r === "string" ? { name: r.toUpperCase(), gender: "" } : { ...r, name: (r.name || "").toUpperCase() });
    if (!roster.some((r) => r.gender === "Male" || r.gender === "Female")) {
      sectionRows.forEach((r) => bodyRows.push(renderEnrolledRow(r, ++flatCount)));
      ungenderedSections.push(sectionMap.get(sectionId) || "");
      continue;
    }
    sectionRows.forEach((r) => {
      const idx = roster.findIndex((ro) =>
        matchesNameSearch(r.studentName, ro.name) || matchesNameSearch(ro.name, r.studentName));
      r.rosterIndex = idx;
      r.gender = idx >= 0 ? roster[idx].gender : "";
    });
    const prefix = multiSection ? `${escAttr(sectionMap.get(sectionId) || "")} — ` : "";
    const groups = [
      ["MALE", sectionRows.filter((r) => r.gender === "Male").sort((a, b) => a.rosterIndex - b.rosterIndex)],
      ["FEMALE", sectionRows.filter((r) => r.gender === "Female").sort((a, b) => a.rosterIndex - b.rosterIndex)],
      ["NOT ON ROSTER / NO GENDER", sectionRows.filter((r) => r.gender !== "Male" && r.gender !== "Female")],
    ];
    for (const [label, groupRows] of groups) {
      if (groupRows.length === 0) continue;
      bodyRows.push(`<tr class="gender-group"><td colspan="5">${prefix}${label}</td></tr>`);
      groupRows.forEach((r, i) => bodyRows.push(renderEnrolledRow(r, i + 1)));
    }
  }

  // Flat list = that section's roster has no Male/Female set yet. Say so,
  // so the missing MALE/FEMALE blocks don't look like a bug.
  const genderNote = ungenderedSections.length === 0 ? "" : `
    <p class="muted">Tip: set Male/Female for each name in <strong>Set Roster</strong>${multiSection ? ` (${escAttr(ungenderedSections.join(", "))})` : ""} to arrange this list like the Class Record (MALE block, then FEMALE).</p>`;

  list.innerHTML = masterListLinkControl + (rows.length
    ? `${genderNote}<table class="records-grid"><thead><tr><th>#</th><th>Name</th><th>Gmail</th><th>Section</th><th></th></tr></thead><tbody>
        ${bodyRows.join("")}
      </tbody></table>`
    : '<p class="muted">No students enrolled yet.</p>');

  // Approve a pending join: mark it approved and stamp seen:true so it also
  // clears the "new joins" notification bucket. The teacher can Edit name
  // first (button beside this) to fix the student's chosen name before
  // approving - a canActAsOwner update, allowed by firestore.rules.
  list.querySelectorAll("[data-approve-enrollment]").forEach((b) =>
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        await updateDoc(doc(db, "enrollments", b.dataset.approveEnrollment), { status: "approved", seen: true });
        invalidateStructure(); // cached names/headcounts changed
      } catch (err) {
        alert("Couldn't approve: " + friendlyError(err));
        b.disabled = false;
        return;
      }
      openEnrolled(onlySectionId);
      refreshNotifications();
    }));

  list.querySelectorAll("[data-view-as]").forEach((b) =>
    b.addEventListener("click", () => {
      // Scope the preview to THIS teacher's classes (asOwner) so a regular
      // teacher's owner-scoped reads pass firestore.rules; the super admin's
      // preview stays cross-teacher (js/student.js ignores asOwner for them).
      const url = `student.html?asStudentUID=${encodeURIComponent(b.dataset.viewAs)}` +
        `&asStudentEmail=${encodeURIComponent(b.dataset.vemail)}` +
        `&asStudentName=${encodeURIComponent(b.dataset.vname)}` +
        `&asOwner=${encodeURIComponent(state.viewAsEmail)}`;
      // Same window, not a new tab: from the installed PWA a new tab escapes
      // into the system browser. The preview's banner has a Back button.
      location.href = url;
    }));

  const linkSelect = el("master-list-link-select");
  if (linkSelect) {
    linkSelect.addEventListener("change", async () => {
      const newListId = linkSelect.value || null;
      await updateDoc(doc(db, "sections", onlySectionId), { masterListId: newListId });
      toast(newListId ? "Linked to that master list." : "Unlinked.");
      openEnrolled(onlySectionId);
    });
  }

  // Fixes a garbled/raw Google display name (common when a section had no
  // roster to pick from at join time) without needing the student to
  // rejoin - renameStudentEverywhere() also updates that student's
  // existing submissions, not just this one enrollment doc, so their
  // corrected name shows consistently everywhere.
  list.querySelectorAll("[data-edit-enrollment]").forEach((b) =>
    b.addEventListener("click", () => {
      const enrollmentId = b.dataset.editEnrollment;
      const cell = el(`enroll-name-${enrollmentId}`);
      const current = b.dataset.raw;
      cell.innerHTML = `<input id="edit-enroll-${escAttr(enrollmentId)}" value="${escAttr(current)}" style="margin-bottom:0;" />`;
      const input = el(`edit-enroll-${enrollmentId}`);
      input.focus();
      input.select();
      let saved = false;
      const save = async () => {
        if (saved) return;
        saved = true;
        const name = input.value.trim();
        if (name && name !== current) {
          await renameStudentEverywhere(b.dataset.uid, name);
        }
        openEnrolled(onlySectionId);
      };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
      input.addEventListener("blur", save);
    }));

  list.querySelectorAll("[data-remove-enrollment]").forEach((b) =>
    b.addEventListener("click", async () => {
      const wasRequested = b.dataset.leaveRequested === "true";
      const msg = wasRequested
        ? "Remove this student's enrollment? They requested to leave this class. This frees their roster name for someone else to claim, and they'd need to join again with the class QR code or a new invite."
        : "Remove this student's enrollment? This frees their roster name for someone else to claim, and they'd need to join again with the class QR code or a new invite.";
      const ok = confirm(msg);
      if (!ok) return;
      const done = await runGuarded(b, "Couldn't remove the student. Please try again.", async () => {
        await deleteDoc(doc(db, "enrollments", b.dataset.removeEnrollment));
        invalidateStructure(); // cached names/headcounts changed
      });
      if (!done) return;
      toast("Removed.");
      openEnrolled(onlySectionId);
      refreshNotifications();
    }));

  // Decline a leave request without removing the student: clear the flag but
  // keep the enrollment (and all their submitted work). The owner is allowed to
  // write enrollment fields by firestore.rules (canActAsOwner), so no rules
  // change is needed. The student can always request again from their side.
  list.querySelectorAll("[data-decline-leave]").forEach((b) =>
    b.addEventListener("click", async () => {
      const ok = confirm("Keep this student in the class and clear their leave request? They stay enrolled with all their work; they can request to leave again if they want.");
      if (!ok) return;
      b.disabled = true;
      try {
        await updateDoc(doc(db, "enrollments", b.dataset.declineLeave), { leaveRequested: false });
      } catch (err) {
        alert("Couldn't update: " + friendlyError(err));
        return;
      }
      openEnrolled(onlySectionId);
      refreshNotifications();
    }));

  show("view-enrolled");
}
el("open-enrolled").addEventListener("click", () => openEnrolled());
el("open-enrolled-section").addEventListener("click", () => openEnrolled(state.sectionId));
el("back-to-subject-from-enrolled").addEventListener("click", () => show(enrolledBackView));
el("build-master-list-btn").addEventListener("click", () => {
  if (enrolledSectionId) buildMasterListFromSection(enrolledSectionId);
});

// Pulls real name+email pairs from an already-enrolled section's
// enrollments (self-reported at sign-in, so these are verified emails,
// not retyped by the teacher) into a new reusable masterLists doc - the
// "sync this section's roster to my other subject" entry point.
async function buildMasterListFromSection(sectionId) {
  const msg = el("build-master-list-message");
  const enrollSnap = await getDocs(ownerScopedQuery("enrollments", where("sectionId", "==", sectionId)));
  const owned = enrollSnap.docs.filter((d) => ownedByViewAs(d.data())).map((d) => d.data());
  const candidates = owned.filter((e) => e.studentEmail);
  const skippedNoEmail = owned.length - candidates.length;
  if (candidates.length === 0) {
    msg.textContent = "No enrolled students with an email on file.";
    return;
  }
  const name = prompt('Name this student list (e.g. "Grade 12 TVL-ICT"):', el("enrolled-view-name").textContent);
  if (name === null) return;
  const trimmed = name.trim();
  if (!trimmed) return;

  msg.textContent = "Saving...";
  try {
    const listRef = await addDoc(collection(db, "masterLists"), {
      ownerEmail: state.viewAsEmail,
      name: trimmed,
      students: candidates.map((e) => ({ name: e.studentName, email: e.studentEmail.toLowerCase(), gender: "" })),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    // Links this section to the list it was just built from, so future
    // enrollees sync back into it automatically - see syncEnrolleesToMasterList().
    await updateDoc(doc(db, "sections", sectionId), { masterListId: listRef.id });
    msg.textContent = `Saved ${candidates.length} students to "${trimmed}"${skippedNoEmail ? ` (skipped ${skippedNoEmail} with no email on file)` : ""}. Find it under Student Lists in the header.`;
  } catch (err) {
    msg.textContent = "Couldn't save: " + err.message;
  }
}

// ---------- assignments ----------
// ---------- Lesson Planner (site owner, own classes only) ----------
// The owner check is needed too: a reload reopens a viewed teacher's class as
// "My Classes".
function isPlannerView(section) {
  return currentUser.email === ADMIN_EMAIL && state.viewAsEmail === ADMIN_EMAIL
    && (section.ownerEmail || ADMIN_EMAIL) === ADMIN_EMAIL;
}
let planner = null; // the mounted planner card
function closePlanner() {
  planner?.destroy();
  planner = null;
  state.plan = null;
  // A day picked for one class must never be saved on another class's post.
  planDayPicked = false;
  for (const prefix of ["assignment", "edit-assignment"]) fillPlanDaySelect(prefix, "");
  el("planner-card").classList.add("hidden");
}
async function openPlanner(sectionId) {
  const card = el("planner-card");
  card.classList.remove("hidden");
  card.innerHTML = '<p class="muted">Loading the lesson plan…</p>';
  try {
    const { mountPlanner } = await import("./planner-ui.js?v=7");
    if (state.sectionId !== sectionId || planner) return;
    planner = mountPlanner(card, {
      ownerEmail: ADMIN_EMAIL, sectionId, term: state.subjectTerm, schoolYear: state.subjectYear,
      posts: state.sectionPosts?.sectionId === sectionId ? state.sectionPosts.posts : null,
      openPost: openAssignment,
      onScoresChanged: () => refreshNotifications(),
      onPlan: (plan) => { state.plan = plan; refreshPlanDaySelects(); },
    });
  } catch (err) {
    console.error(err);
    if (state.sectionId === sectionId) card.innerHTML = '<p class="muted">The lesson planner could not load. Refresh to try again.</p>';
  }
}
function setSectionPosts(sectionId, posts) {
  state.sectionPosts = { sectionId, posts };
  planner?.setPosts(posts);
}
const plannerPost = (id, a) => ({
  id, title: a.title || "", lesson: a.lesson || "", planDay: a.planDay || "", type: a.type || "", dueDate: a.dueDate || "",
});

async function openSection(sectionId) {
  const seq = ++navSeq;
  state.sectionId = sectionId;
  state.assignmentId = null;
  const section = await loadSection(sectionId);
  if (seq !== navSeq) return superseded();
  drawnSectionId = sectionId;
  el("section-view-name").textContent = section.sectionName;
  // Kept on state so loadAssignments() can build a shareable announcement
  // (title + class + due + join link) without re-fetching the section.
  state.joinCode = section.joinCode;
  state.sectionName = section.sectionName;
  // Managed, ordered topics for this section (groups the student outline).
  state.topics = Array.isArray(section.topics) ? section.topics.slice() : [];
  state.autoOrder = section.autoOrder === true;
  // Only the primary owner, on their own class, may switch it.
  el("auto-order-row").classList.toggle("hidden", !isPlannerView(section));
  closePlanner();
  state.sectionPosts = null;
  if (isPlannerView(section)) openPlanner(sectionId); // not awaited: the page must not wait for it
  renderTopicsPanel();
  refreshLessonSelects();

  // Preload the already-saved roster (if any) so it's editable right away,
  // instead of only being visible right after a fresh upload. Older
  // sections saved a plain string[] before gender tracking existed -
  // normalize those to {name, gender: ""} on load.
  rosterPreviewNames = rosterEntries(section.roster);
  pendingDuplicateReview = [];
  el("roster-message").textContent = "";
  el("roster-preview").innerHTML = "";
  el("roster-duplicate-review").innerHTML = "";
  if (rosterPreviewNames.length > 0) renderRosterPreview();

  show("view-section");
  const done = loadAssignments();

  // Fired off without blocking the section from opening - invites/master-list
  // reads are extra round-trips on top of the section doc itself, and
  // gating show("view-section") on them made "Open" feel frozen on slow
  // connections. state.sectionId guard drops a stale response if the
  // teacher already navigated to a different section before this resolves.
  el("add-student-panel").innerHTML = '<p class="muted">Loading…</p>';
  Promise.all([getPendingInvites(), getMasterLists()])
    .then(([invitesBySection, masterLists]) => {
      if (state.sectionId !== sectionId) return;
      renderAddStudentPanel(el("add-student-panel"), sectionId, section, invitesBySection.get(sectionId) || [], masterLists);
    })
    .catch((err) => {
      if (state.sectionId !== sectionId) return;
      el("add-student-panel").innerHTML = `<p class="muted">Couldn't load: ${err.message}</p>`;
    });
  return { done };
}

// ---------- managed, reorderable topics (per section) ----------
// Topics live as an ordered string[] on the section doc (state.topics). They
// group a post in the student's course outline: a post's topic is stored in
// its `lesson` field (unchanged, so legacy free-text lessons still work), and
// the section's ordered topics array is what sequences the outline. No new
// collection and no firestore.rules change - a section update is already
// owner-scoped.
// Student-controlled values: only http(s) links become <a href>, only data:image/ becomes <img src>.
function isImageDataUrl(u) { return /^data:image\//i.test(String(u || "")); }

// Options for a topic <select>: a "no topic" default, every managed topic,
// and (so an edit never loses a legacy value) the current value if unlisted.
function topicOptionsHtml(current) {
  const cur = current || "";
  let names = state.topics.slice();
  if (cur && !names.includes(cur)) names.push(cur);
  if (state.autoOrder) names = sortTopics(names, state.topics);
  return `<option value="">— No topic (General) —</option>` +
    names.map((t) => `<option value="${escAttr(t)}"${t === cur ? " selected" : ""}>${escAttr(t)}</option>`).join("");
}
// ---------- "Plan day" on the post forms ----------
// Shown only when the class has a lesson plan, which only the owner's own view
// loads. "" means match by topic. A day that is gone stays listed, so an edit
// never loses the link by itself.
function fillPlanDaySelect(prefix, current) {
  const days = state.plan?.days || [];
  const select = el(`${prefix}-plan-day`);
  el(`${prefix}-plan-day-wrap`).classList.toggle("hidden", !days.length);
  const options = [...days].sort((a, b) => a.week - b.week || a.day - b.day)
    .map((d) => [d.id, `Week ${d.week} Day ${d.day}: ${d.topic}`]);
  if (current && !days.some((d) => d.id === current)) options.push([current, "Linked day (not in the plan)"]);
  select.innerHTML = '<option value="">Match by topic (automatic)</option>'
    + options.map(([value, text]) => `<option value="${escAttr(value)}">${escAttr(text)}</option>`).join("");
  select.value = current || "";
}
function refreshPlanDaySelects() {
  for (const prefix of ["assignment", "edit-assignment"]) fillPlanDaySelect(prefix, el(`${prefix}-plan-day`).value);
}
let planDayPicked = false; // the teacher chose a day on the create form
el("assignment-plan-day").addEventListener("change", () => { planDayPicked = true; });
function matchPlanDay() {
  if (planDayPicked || !state.plan) return;
  const topic = parseTopic(el("assignment-lesson").value);
  // As the cards do: a topic that names another term is not this term's day.
  const named = /\bterm\s*(\d+)/i.exec(el("assignment-lesson").value)?.[1];
  const mine = /\d+/.exec(state.plan.term)?.[0];
  const day = topic && (!named || !mine || named === mine)
    && state.plan.days.find((d) => d.week === topic.week && d.day === topic.day);
  el("assignment-plan-day").value = day ? day.id : "";
}
el("assignment-lesson").addEventListener("change", matchPlanDay);
let editPlanDayWas = ""; // the post's saved link, to write planDay only when it changed

function refreshLessonSelects() {
  const c = el("assignment-lesson"); if (c) c.innerHTML = topicOptionsHtml(c.value);
  const e = el("edit-assignment-lesson"); if (e) e.innerHTML = topicOptionsHtml(e.value);
}

// Applies one change to the list as it is stored NOW, not as this page loaded
// it: the module agent (or another tab) may have added topics since. Returns
// the saved list, or null when it could not be saved.
async function saveTopics(op) {
  const sectionId = state.sectionId;
  const ref = doc(db, "sections", sectionId);
  let topics = null;
  try {
    topics = await runTransaction(db, async (tx) => {
      const next = applyTopicOp((await tx.get(ref)).data().topics, op);
      tx.update(ref, { topics: next });
      return next;
    });
  } catch (err) {
    console.error("topic save failed:", err);
    alert("Couldn't save the topic: " + friendlyError(err));
  }
  if (topics) invalidateStructure();
  const shown = topics || await getDoc(ref).then((s) => s.data().topics || []).catch(() => state.topics);
  if (state.sectionId === sectionId) {
    state.topics = shown;
    renderTopicsPanel();
    refreshLessonSelects();
  }
  return topics;
}

function renderTopicsPanel() {
  const panel = el("topics-panel");
  if (!panel) return;
  const auto = state.autoOrder;
  el("auto-order").checked = auto;
  el("topics-hint").textContent = auto
    ? "Topics are listed by week, then day. Names without a week number stay after the weeks."
    : "Topics group your posts in the student's course outline, in the order below. Use the arrows to reorder.";
  const shown = auto ? sortTopics(state.topics, state.topics) : state.topics;
  if (shown.length === 0) {
    panel.innerHTML = '<p class="muted">No topics yet. Add one below — posts without a topic fall under "General".</p>';
    return;
  }
  panel.innerHTML = shown.map((t, i) => `
    <div class="topic-row">
      <span class="topic-name">${escAttr(t)}</span>
      <span class="topic-actions">
        ${auto ? "" : `<button type="button" class="secondary" data-topic-up="${i}"${i === 0 ? " disabled" : ""} title="Move up" aria-label="Move up">&#8593;</button>
        <button type="button" class="secondary" data-topic-down="${i}"${i === shown.length - 1 ? " disabled" : ""} title="Move down" aria-label="Move down">&#8595;</button>`}
        <button type="button" class="secondary" data-topic-rename="${i}">Rename</button>
        <button type="button" class="danger icon" data-topic-del="${i}" title="Remove topic" aria-label="Remove topic">&times;</button>
      </span>
    </div>`).join("");
  panel.querySelectorAll("[data-topic-up]").forEach((b) => b.addEventListener("click", () => moveTopic(shown[+b.dataset.topicUp], -1)));
  panel.querySelectorAll("[data-topic-down]").forEach((b) => b.addEventListener("click", () => moveTopic(shown[+b.dataset.topicDown], 1)));
  panel.querySelectorAll("[data-topic-rename]").forEach((b) => b.addEventListener("click", () => renameTopic(shown[+b.dataset.topicRename])));
  panel.querySelectorAll("[data-topic-del]").forEach((b) => b.addEventListener("click", () => deleteTopic(shown[+b.dataset.topicDel])));
}

el("auto-order").addEventListener("change", async (e) => {
  const sectionId = state.sectionId;
  const autoOrder = e.target.checked;
  try {
    await updateDoc(doc(db, "sections", sectionId), { autoOrder });
  } catch (err) {
    console.error("auto order save failed:", err);
    alert("Couldn't change the order setting: " + friendlyError(err));
    e.target.checked = state.autoOrder;
    return;
  }
  invalidateStructure();
  if (state.sectionId !== sectionId) return;
  state.autoOrder = autoOrder;
  renderTopicsPanel();
  refreshLessonSelects();
  loadAssignments();
});

async function moveTopic(name, dir) {
  if (await saveTopics({ type: "move", name, dir })) loadAssignments();
}

async function deleteTopic(name) {
  if (!confirm(`Remove the topic "${name}" from the ordered list? Posts under it keep the label and still show — they just lose the managed order.`)) return;
  await saveTopics({ type: "delete", name });
}

async function renameTopic(oldName) {
  const next = prompt(`Rename topic "${oldName}" to:`, oldName);
  if (next === null) return;
  const newName = next.trim();
  if (!newName || newName === oldName) return;
  if (state.topics.includes(newName)) { alert("A topic with that name already exists."); return; }
  const sectionId = state.sectionId;
  const saved = await saveTopics({ type: "rename", name: oldName, to: newName });
  if (!saved) return;
  // Unchanged when another writer removed the old name or took the new one.
  if (!saved.includes(newName) || saved.includes(oldName)) { alert("The topic list changed elsewhere, so nothing was renamed."); return; }
  // Repoint every post that was under the old topic name to the new one.
  const snap = await getDocs(query(collection(db, "assignments"), where("sectionId", "==", sectionId)));
  const targets = snap.docs.filter((d) => ownedByViewAs(d.data()) && (d.data().lesson || "") === oldName);
  await Promise.all(targets.map((d) => updateDoc(doc(db, "assignments", d.id), { lesson: newName })));
  if (targets.length) await touchSection(sectionId, { changed: targets.map((d) => d.id) });
  loadAssignments();
}

async function addTopicInline(selectEl) {
  const name = (prompt("New topic name:") || "").trim();
  if (!name) return;
  if (!state.topics.includes(name) && !(await saveTopics({ type: "add", name }))) return;
  selectEl.value = name;
}

el("add-topic-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = el("new-topic-name").value.trim();
  if (!name) return;
  if (state.topics.includes(name)) { alert("That topic already exists."); return; }
  if (await saveTopics({ type: "add", name })) el("new-topic-name").value = "";
});
el("assignment-lesson-add").addEventListener("click", () => addTopicInline(el("assignment-lesson")));
el("edit-assignment-lesson-add").addEventListener("click", () => addTopicInline(el("edit-assignment-lesson")));

function renderActivitiesSummary(assignments) {
  const container = el("activities-summary");
  if (assignments.length === 0) {
    container.innerHTML = "";
    return;
  }
  const groups = [
    ["Written Work", assignments.filter((a) => a.component === "written")],
    ["Performance Task", assignments.filter((a) => a.component === "performance")],
  ];
  const rows = groups
    .filter(([, items]) => items.length > 0)
    .map(([label, items]) => `
      <tr class="gender-group"><td colspan="3">${label}</td></tr>
      ${items.map((a) => `
        <tr>
          <td>${escAttr(a.title)}</td>
          <td>${escAttr(a.totalPoints)}</td>
          <td>${escAttr(a.dueDate || "—")}</td>
        </tr>`).join("")}`)
    .join("");
  container.innerHTML = `
    <details class="card">
      <summary><strong>Activities overview (${assignments.length})</strong></summary>
      <table class="records-grid" style="margin-top:0.75rem;">
        <thead><tr><th>Title</th><th>Points</th><th>Due</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <h3 style="margin-top:1rem;">Student scores</h3>
      <div id="activities-scores"><p class="muted">Loading...</p></div>
    </details>`;
  // Built only the first time the overview is opened: it reads every
  // submission of the section, and those docs can carry base64 photos.
  const details = container.querySelector("details");
  const sectionId = state.sectionId;
  details.addEventListener("toggle", () => {
    if (!details.open || details.dataset.loaded) return;
    details.dataset.loaded = "true";
    renderActivityScores(assignments, sectionId).catch((err) => {
      console.error(err);
      const box = el("activities-scores");
      if (box) box.innerHTML = `<p class="muted">Couldn't load scores - try Refresh.</p>`;
    });
  });
}

// Student x activity score matrix under the Activities overview: one row per
// enrolled student (Class Record MALE/FEMALE order, like Enrolled Students),
// one column per activity (Written Work, then Performance Task, then Other).
// Clicking a cell opens that activity with the student's submission
// highlighted, ready to grade.
// Paper exams with no submission in the app - the teacher types each score
// by hand. Max points live on the section (section.manualExams), scores on
// each enrollment (enrollment.manualScores); both already owner-writable, so
// no firestore.rules change. Not in the student self-edit hasOnly() list,
// so a student can't change their own score.
const MANUAL_EXAMS = [
  { key: "summative1", label: "Summative 1" },
  { key: "summative2", label: "Summative 2" },
  { key: "termExam", label: "Term Exam" },
];

// Count of typed-but-unsaved manual exam boxes on screen; the beforeunload
// guard below warns before a refresh/close would throw them away.
let unsavedManualScores = 0;
window.addEventListener("beforeunload", (e) => {
  if (unsavedManualScores > 0 && document.querySelector(".scores-matrix input.dirty")) {
    e.preventDefault();
    e.returnValue = "";
  }
});

// Sums of decimal scores (e.g. 0.1 + 0.2) pick up float noise; round for display.
function roundPts(n) { return Math.round(n * 100) / 100; }

function flashSaveState(input, ok) {
  input.classList.remove("saved", "save-error");
  input.classList.add(ok ? "saved" : "save-error");
  if (ok) setTimeout(() => input.classList.remove("saved"), 1200);
}

async function renderActivityScores(assignments, sectionId) {
  const box = el("activities-scores");
  const COMPONENT_LABELS = { written: "Written Work", performance: "Performance Task" };
  const groups = ["written", "performance"]
    .map((key) => ({ label: COMPONENT_LABELS[key], items: assignments.filter((a) => a.component === key) }))
    .filter((g) => g.items.length > 0);
  const other = assignments.filter((a) => a.component !== "written" && a.component !== "performance");
  if (other.length > 0) groups.push({ label: "Other", items: other });
  const ordered = groups.flatMap((g) => g.items);

  const [section, enrollSnap, subSnaps] = await Promise.all([
    loadSection(sectionId),
    getDocs(ownerScopedQuery("enrollments", where("sectionId", "==", sectionId))),
    Promise.all(ordered.map((a) => getDocs(ownerScopedQuery("submissions", where("assignmentId", "==", a.id))))),
  ]);
  if (!el("activities-scores") || state.sectionId !== sectionId) return; // navigated away
  const subsByAssignment = new Map(); // assignmentId -> Map(studentUID -> submission)
  ordered.forEach((a, i) => {
    const byStudent = new Map();
    subSnaps[i].forEach((d) => { if (ownedByViewAs(d.data())) byStudent.set(d.data().studentUID, d.data()); });
    subsByAssignment.set(a.id, byStudent);
  });

  const students = enrollSnap.docs
    .filter((d) => ownedByViewAs(d.data()))
    .map((d) => ({ ...d.data(), enrollmentId: d.id }))
    .sort((a, b) => (a.studentName || "").localeCompare(b.studentName || ""));
  if (students.length === 0) {
    box.innerHTML = `<p class="muted">No students enrolled yet.</p>`;
    return;
  }
  const examMax = { ...(section.manualExams || {}) };

  const roster = rosterEntries(section.roster);
  students.forEach((s) => {
    const idx = roster.findIndex((ro) =>
      matchesNameSearch(s.studentName, ro.name) || matchesNameSearch(ro.name, s.studentName));
    s.rosterIndex = idx;
    s.gender = idx >= 0 ? roster[idx].gender : "";
  });
  const byRoster = (a, b) => a.rosterIndex - b.rosterIndex;
  const blocks = roster.some((r) => r.gender === "Male" || r.gender === "Female")
    ? [
        ["MALE", students.filter((s) => s.gender === "Male").sort(byRoster)],
        ["FEMALE", students.filter((s) => s.gender === "Female").sort(byRoster)],
        ["NOT ON ROSTER / NO GENDER", students.filter((s) => s.gender !== "Male" && s.gender !== "Female")],
      ].filter(([, list]) => list.length > 0)
    : [["", students]];

  const STATUS_LABELS = { pending: "To grade", "ai-drafted": "To grade", returned: "Returned" };
  const colCount = ordered.length + MANUAL_EXAMS.length + 4;
  const renderRow = (s, n) => {
    let earned = 0, possible = 0, missing = 0;
    const cells = ordered.map((a) => {
      const sub = subsByAssignment.get(a.id).get(s.studentUID);
      const attrs = `class="score-cell" data-score-assignment="${escAttr(a.id)}" data-score-student="${escAttr(s.studentName || "")}" title="Open ${escAttr(a.title)}"`;
      if (!sub) { missing++; return `<td ${attrs}><span class="muted">—</span></td>`; }
      if (sub.status === "published") {
        const score = Number(sub.finalGrade?.score) || 0;
        earned += score;
        possible += Number(a.totalPoints) || 0;
        const note = penaltyNote(a.totalPoints, sub.returnCount);
        return note
          ? `<td class="score-cell" data-score-assignment="${escAttr(a.id)}" data-score-student="${escAttr(s.studentName || "")}" title="${escAttr(note)}">${score}/${escAttr(a.totalPoints)}*</td>`
          : `<td ${attrs}>${score}/${escAttr(a.totalPoints)}</td>`;
      }
      const label = STATUS_LABELS[sub.status] || sub.status;
      return `<td ${attrs}><span class="status-${sub.status === "returned" ? "returned" : "pending"}">${escAttr(label)}</span></td>`;
    }).join("");
    const scores = s.manualScores || {};
    const examCells = MANUAL_EXAMS.map((ex) => {
      const v = scores[ex.key];
      if (v != null && examMax[ex.key] != null) { earned += Number(v); possible += Number(examMax[ex.key]); }
      return `<td class="manual-cell"><input type="number" min="0" step="any" inputmode="decimal" class="manual-score"
        data-exam="${ex.key}" data-enrollment="${escAttr(s.enrollmentId)}" value="${escAttr(v ?? "")}"
        aria-label="${ex.label} score" /></td>`;
    }).join("");
    const total = possible ? `${roundPts(earned)}/${roundPts(possible)}` : "—";
    const missingCell = `<span class="status-${missing > 0 ? "returned" : "published"}">${missing}</span>`;
    return `<tr><td>${n}</td><td>${escAttr(displayStudentName(s.studentName))}${s.status === "pending" ? ' <span class="muted">(pending)</span>' : ""}</td>${cells}${examCells}<td><strong>${total}</strong></td><td>${missingCell}</td></tr>`;
  };
  const bodyRows = blocks.map(([label, list]) =>
    (label ? `<tr class="gender-group"><td colspan="${colCount}">${label}</td></tr>` : "")
    + list.map((s, i) => renderRow(s, i + 1)).join("")).join("");

  box.innerHTML = `
    <p class="muted">Score = published grade. "To grade" = submitted, not yet published. — = no submission. Tap a cell to open that activity.
    <strong>Exams (manual):</strong> type the max points in the header and each student's score, then click <strong>Save</strong> (yellow boxes = not saved yet). Total = published scores + exam scores that have a max set.</p>
    <details class="exam-import">
      <summary>&#128229; Import exam scores from Excel</summary>
      <p class="muted">Upload your item-analysis workbook (the one with the <strong>Learner</strong> and <strong>Score</strong> columns). Scores are read in this browser - the file isn't uploaded anywhere.</p>
      <div class="exam-import-controls">
        <label>Exam
          <select id="exam-import-key">${MANUAL_EXAMS.map((ex) => `<option value="${ex.key}">${ex.label}</option>`).join("")}</select>
        </label>
        <label>File <input id="exam-import-file" type="file" accept=".xlsx,.xls" /></label>
        <label class="hidden" id="exam-import-sheet-wrap">Sheet / class <select id="exam-import-sheet"></select></label>
        <label class="hidden" id="exam-import-max-wrap">Highest possible score <input id="exam-import-max" type="number" min="1" step="any" inputmode="decimal" /></label>
      </div>
      <div id="exam-import-preview"></div>
    </details>
    <div class="scores-matrix">
      <table class="records-grid">
        <thead>
          <tr><th rowspan="2">#</th><th rowspan="2">Student</th>
            ${groups.map((g) => `<th colspan="${g.items.length}">${g.label}</th>`).join("")}
            <th colspan="${MANUAL_EXAMS.length}">Exams (manual)</th>
            <th rowspan="2">Total</th><th rowspan="2">Missing</th></tr>
          <tr>${ordered.map((a) => `<th><button type="button" class="link-button" data-score-assignment="${escAttr(a.id)}" title="Open ${escAttr(a.title)}">${escAttr(a.title)}</button><br><span class="muted">${escAttr(a.totalPoints)} pts</span></th>`).join("")}
            ${MANUAL_EXAMS.map((ex) => `<th>${ex.label}<br><label class="muted manual-max-label">max
              <input type="number" min="0" step="any" inputmode="decimal" class="manual-score manual-max" data-exam-max="${ex.key}"
                value="${escAttr(examMax[ex.key] ?? "")}" placeholder="pts" aria-label="${ex.label} max points" /></label></th>`).join("")}</tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
    <div class="manual-save-bar">
      <button type="button" id="manual-scores-save" disabled>&#128190; Save scores</button>
      <span id="manual-scores-status" class="muted" role="status"></span>
    </div>`;
  box.querySelectorAll("[data-score-assignment]").forEach((n) => n.addEventListener("click", (e) => {
    e.stopPropagation();
    if (n.dataset.scoreStudent) highlightStudentName = n.dataset.scoreStudent;
    openAssignment(n.dataset.scoreAssignment);
  }));

  wireExamImport({ box, students, roster, sectionId, examMax, rerender: () => renderActivityScores(assignments, sectionId) });

  // Typed scores stay local until the teacher clicks Save (explicit save,
  // by request - no auto-save on blur). "Dirty" = value differs from the
  // input's defaultValue, which is the last saved value. One writeBatch
  // saves every changed score + max; field-path updates touch only that key.
  const saveBtn = box.querySelector("#manual-scores-save");
  const saveStatus = box.querySelector("#manual-scores-status");
  const allInputs = () => [...box.querySelectorAll(".scores-matrix input[data-exam], .scores-matrix input[data-exam-max]")];
  const dirtyInputs = () => allInputs().filter((i) => i.value.trim() !== i.defaultValue.trim());
  const liveMax = (key) => {
    const i = box.querySelector(`input[data-exam-max="${key}"]`);
    const n = i ? parseManualNumber(i.value) : null;
    return n === null || Number.isNaN(n) ? null : n;
  };

  // Recomputes one row's Total from what's typed right now (saved or not).
  function retotalRow(row) {
    const first = row.querySelector("input[data-enrollment]");
    if (!first) return;
    const s = students.find((st) => st.enrollmentId === first.dataset.enrollment);
    if (!s) return;
    let earned = 0, possible = 0;
    ordered.forEach((a) => {
      const sub = subsByAssignment.get(a.id).get(s.studentUID);
      if (sub?.status === "published") { earned += Number(sub.finalGrade?.score) || 0; possible += Number(a.totalPoints) || 0; }
    });
    row.querySelectorAll("input[data-exam]").forEach((i) => {
      const v = parseManualNumber(i.value);
      const max = liveMax(i.dataset.exam);
      if (v !== null && !Number.isNaN(v) && max !== null) { earned += v; possible += max; }
    });
    const totalCell = row.children[row.children.length - 2];
    if (totalCell) totalCell.innerHTML = `<strong>${possible ? `${roundPts(earned)}/${roundPts(possible)}` : "—"}</strong>`;
  }

  function invalidReason(input) {
    const n = parseManualNumber(input.value);
    if (Number.isNaN(n)) return "not a number";
    if (input.dataset.exam && n !== null) {
      const max = liveMax(input.dataset.exam);
      if (max !== null && n > max) return `above max ${max}`;
    }
    return "";
  }

  function refreshSaveState() {
    const dirty = dirtyInputs();
    allInputs().forEach((i) => {
      i.classList.toggle("dirty", dirty.includes(i));
      i.classList.toggle("save-error", !!invalidReason(i));
    });
    unsavedManualScores = dirty.length;
    saveBtn.disabled = dirty.length === 0;
    saveBtn.textContent = dirty.length ? `\u{1F4BE} Save ${dirty.length} change${dirty.length === 1 ? "" : "s"}` : "\u{1F4BE} Save scores";
    saveStatus.textContent = dirty.length ? "Not saved yet." : "";
  }

  allInputs().forEach((input) => input.addEventListener("input", () => {
    input.classList.remove("saved");
    if (input.dataset.examMax) box.querySelectorAll("tbody tr").forEach(retotalRow);
    else retotalRow(input.closest("tr"));
    refreshSaveState();
  }));

  // Keyboard entry: Enter / Down = next student in the same exam column, Up =
  // previous. Paste of a newline-separated column (copied from Excel) fills
  // downward from the focused box; each box gets a real `input` event so the
  // yellow/validation/total handling above runs unchanged.
  const matrixEl = box.querySelector(".scores-matrix");
  // Sticky offsets for css/style.css: first header row height + "#" column width.
  const hdr1 = matrixEl.querySelector("thead tr:first-child");
  const hashTh = matrixEl.querySelector("thead tr:first-child th");
  if (hdr1) matrixEl.style.setProperty("--sm-h1", `${hdr1.offsetHeight}px`);
  if (hashTh) matrixEl.style.setProperty("--sm-col1", `${hashTh.offsetWidth}px`);
  const columnOf = (input) => [...matrixEl.querySelectorAll(`tbody input[data-exam="${input.dataset.exam}"]`)];
  matrixEl.addEventListener("keydown", (e) => {
    const input = e.target;
    if (!input.matches?.("input[data-exam]")) return;
    if (e.key !== "Enter" && e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const col = columnOf(input);
    const next = col[col.indexOf(input) + (e.key === "ArrowUp" ? -1 : 1)];
    e.preventDefault();
    if (next) { next.focus(); next.select(); }
  });
  matrixEl.addEventListener("paste", (e) => {
    const input = e.target;
    if (!input.matches?.("input[data-exam]")) return;
    const text = (e.clipboardData?.getData("text") || "").replace(/\r/g, "");
    const lines = text.split("\n");
    if (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
    if (!lines.length) return;
    const nums = lines.map((l) => parseManualNumber(l.trim()));
    // Single value or anything non-numeric: normal paste.
    if (lines.length < 2 || nums.some((n) => Number.isNaN(n))) return;
    e.preventDefault();
    const col = columnOf(input);
    const start = col.indexOf(input);
    nums.forEach((n, k) => {
      const target = col[start + k];
      if (!target) return;
      target.value = n === null ? "" : String(n);
      target.dispatchEvent(new Event("input", { bubbles: true }));
    });
  });

  saveBtn.addEventListener("click", async () => {
    const dirty = dirtyInputs();
    // A lowered max can leave SAVED scores in that column above it, and those
    // boxes aren't dirty - so when a max changed, check its whole column too.
    const toCheck = new Set(dirty);
    dirty.forEach((i) => {
      if (i.dataset.examMax) box.querySelectorAll(`input[data-exam="${i.dataset.examMax}"]`).forEach((c) => toCheck.add(c));
    });
    const bad = [...toCheck].filter(invalidReason);
    if (bad.length) {
      bad[0].focus();
      alert(`${bad.length} box${bad.length === 1 ? " has" : "es have"} a wrong value (${invalidReason(bad[0])}). Fix the red box${bad.length === 1 ? "" : "es"} first.`);
      return;
    }
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";
    try {
      const batch = writeBatch(db);
      const sectionUpdate = {};
      const byEnrollment = new Map();
      dirty.forEach((i) => {
        const n = parseManualNumber(i.value);
        const val = n === null ? deleteField() : n;
        if (i.dataset.examMax) sectionUpdate[`manualExams.${i.dataset.examMax}`] = val;
        else {
          const u = byEnrollment.get(i.dataset.enrollment) || {};
          u[`manualScores.${i.dataset.exam}`] = val;
          byEnrollment.set(i.dataset.enrollment, u);
        }
      });
      if (Object.keys(sectionUpdate).length) batch.update(doc(db, "sections", sectionId), sectionUpdate);
      byEnrollment.forEach((u, id) => batch.update(doc(db, "enrollments", id), u));
      await batch.commit();
      // Saved: the typed values become the new baseline.
      dirty.forEach((i) => {
        i.defaultValue = i.value;
        const n = parseManualNumber(i.value);
        if (i.dataset.examMax) { if (n === null) delete examMax[i.dataset.examMax]; else examMax[i.dataset.examMax] = n; }
        else {
          const st = students.find((x) => x.enrollmentId === i.dataset.enrollment);
          if (st) {
            st.manualScores = { ...(st.manualScores || {}) };
            if (n === null) delete st.manualScores[i.dataset.exam]; else st.manualScores[i.dataset.exam] = n;
          }
        }
        flashSaveState(i, true);
      });
      refreshSaveState();
      saveStatus.textContent = `Saved ${dirty.length} change${dirty.length === 1 ? "" : "s"}.`;
    } catch (err) {
      console.error(err);
      refreshSaveState();
      saveStatus.textContent = "Couldn't save - check your connection and click Save again.";
      alert("Couldn't save the scores - check your connection and try again. Your typed scores are still here.");
    }
  });
  refreshSaveState();
}

// Fills one manual exam column from the teacher's item-analysis workbook.
// All parsing is client-side (SheetJS); names are matched to enrollments with
// the same fuzzy word match used everywhere else, and anything ambiguous is
// flagged, never guessed. One writeBatch saves every matched score + the max.
function wireExamImport({ box, students, roster, sectionId, examMax, rerender }) {
  const fileInput = box.querySelector("#exam-import-file");
  const sheetSelect = box.querySelector("#exam-import-sheet");
  const keySelect = box.querySelector("#exam-import-key");
  const maxInput = box.querySelector("#exam-import-max");
  const preview = box.querySelector("#exam-import-preview");
  let workbook = null;
  let parsed = null; // { rows, maxScore }

  // Every name an enrollment might appear under in the workbook: its own
  // studentName plus the roster name it was matched to.
  const candidates = students.map((s) => ({
    s, names: [s.studentName, s.rosterIndex >= 0 ? roster[s.rosterIndex].name : ""].filter(Boolean),
  }));
  const matchFor = (excelName) => {
    const hits = candidates.filter((c) => c.names.some((n) =>
      matchesNameSearch(n, excelName) || matchesNameSearch(excelName, n)));
    return hits.length === 1 ? { student: hits[0].s } : { problem: hits.length ? "more than one match" : "no match" };
  };

  function renderPreview() {
    if (!parsed) { preview.innerHTML = ""; return; }
    const key = keySelect.value;
    const max = parseManualNumber(maxInput.value);
    const used = new Set();
    const rows = parsed.rows.map((r) => {
      const m = matchFor(r.name);
      if (m.student && used.has(m.student.enrollmentId)) return { ...r, problem: "same student twice" };
      if (m.student) used.add(m.student.enrollmentId);
      const overMax = max != null && !Number.isNaN(max) && r.score > max;
      return { ...r, ...m, problem: m.problem || (overMax ? `above max ${max}` : "") };
    });
    const ok = rows.filter((r) => !r.problem);
    const bad = rows.filter((r) => r.problem);
    const notInFile = students.filter((s) => !used.has(s.enrollmentId));
    preview.innerHTML = `
      <p><strong>${ok.length}</strong> score${ok.length === 1 ? "" : "s"} ready${bad.length ? `, <span class="status-returned">${bad.length} need checking</span>` : ""}.
        ${notInFile.length ? `<span class="muted">${notInFile.length} enrolled student(s) not in this sheet - left unchanged.</span>` : ""}</p>
      <div class="scores-matrix">
        <table class="records-grid">
          <thead><tr><th>Name in Excel</th><th>Student in class</th><th>Score</th></tr></thead>
          <tbody>${rows.map((r) => {
            const old = r.student?.manualScores?.[key];
            const change = r.student && old != null && old !== r.score ? ` <span class="muted">(was ${escAttr(old)})</span>` : "";
            return `<tr${r.problem ? ' class="import-problem"' : ""}><td>${escAttr(r.name)}</td>
              <td>${r.student ? escAttr(displayStudentName(r.student.studentName)) : ""}${r.problem ? ` <span class="status-returned">&#9888; ${r.problem}</span>` : ""}</td>
              <td>${escAttr(r.score)}${change}</td></tr>`;
          }).join("")}</tbody>
        </table>
      </div>
      <button type="button" id="exam-import-save" ${ok.length && max != null && !Number.isNaN(max) ? "" : "disabled"}>
        Save ${ok.length} score${ok.length === 1 ? "" : "s"} to ${MANUAL_EXAMS.find((ex) => ex.key === key).label}</button>
      ${max == null || Number.isNaN(max) ? `<span class="muted">Type the highest possible score first.</span>` : ""}
      ${bad.length ? `<p class="muted">Rows marked &#9888; are skipped - type those scores in the table below by hand.</p>` : ""}`;
    preview.querySelector("#exam-import-save")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      // The re-render after saving rebuilds the whole matrix, which would
      // silently throw away scores typed by hand but not yet saved.
      const unsavedTyped = box.querySelectorAll(".scores-matrix input.dirty").length;
      if (unsavedTyped > 0 && !confirm(`You have ${unsavedTyped} typed score${unsavedTyped === 1 ? "" : "s"} that ${unsavedTyped === 1 ? "isn't" : "aren't"} saved yet. Importing will discard ${unsavedTyped === 1 ? "it" : "them"}. Import anyway?`)) return;
      btn.disabled = true;
      btn.textContent = "Saving...";
      try {
        const batch = writeBatch(db);
        ok.forEach((r) => batch.update(doc(db, "enrollments", r.student.enrollmentId), { [`manualScores.${key}`]: r.score }));
        batch.update(doc(db, "sections", sectionId), { [`manualExams.${key}`]: max });
        await batch.commit();
        toast(`Saved ${ok.length} score${ok.length === 1 ? "" : "s"}.`);
        rerender();
      } catch (err) {
        console.error(err);
        btn.disabled = false;
        btn.textContent = "Try saving again";
        alert("Couldn't save the scores - check your connection and try again.");
      }
    });
  }

  function parseSheet() {
    try {
      parsed = readExamScores(workbook.Sheets[sheetSelect.value]);
      maxInput.value = parsed.maxScore ?? (examMax[keySelect.value] ?? "");
    } catch (err) {
      parsed = null;
      preview.innerHTML = `<p class="status-returned">${escAttr(err.message)} Pick the right sheet above.</p>`;
      return;
    }
    renderPreview();
  }

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file) return;
    preview.innerHTML = `<p class="muted">Reading file...</p>`;
    try {
      await loadScriptOnce(XLSX_CDN_URL);
      workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
    } catch (err) {
      console.error(err);
      preview.innerHTML = `<p class="status-returned">Couldn't read that file - is it an Excel .xlsx?</p>`;
      return;
    }
    const best = pickBestSheet(workbook.SheetNames, [state.sectionName, state.subjectName]);
    sheetSelect.innerHTML = workbook.SheetNames.map((n) =>
      `<option value="${escAttr(n)}"${n === best ? " selected" : ""}>${escAttr(n)}</option>`).join("");
    box.querySelector("#exam-import-sheet-wrap").classList.remove("hidden");
    box.querySelector("#exam-import-max-wrap").classList.remove("hidden");
    parseSheet();
  });
  sheetSelect.addEventListener("change", parseSheet);
  keySelect.addEventListener("change", renderPreview);
  maxInput.addEventListener("input", renderPreview);
}

// "⋯" overflow menus are plain <details>: close any open one when the user
// clicks elsewhere (or opens another), so they behave like a dropdown.
document.addEventListener("click", (e) => {
  document.querySelectorAll("details.menu[open]").forEach((m) => {
    if (!m.contains(e.target)) m.removeAttribute("open");
  });
});

let assignmentsRenderSeq = 0; // drops late pending-badge fills from a superseded loadAssignments()
async function loadAssignments() {
  const sectionId = state.sectionId;
  const q = query(collection(db, "assignments"), where("sectionId", "==", sectionId));
  // Pending-count badges are best-effort and filled in after the list is drawn
  // (they need the all-pending-submissions read, which can be slow); only the
  // assignments query gates the first paint.
  const snap = await getDocs(q);
  // Another class was opened meanwhile: its own list is the one to show.
  if (state.sectionId !== sectionId) return;
  const assignmentsLoadId = ++assignmentsRenderSeq;
  setSectionPosts(sectionId, snap.docs.map((d) => plannerPost(d.id, d.data())));
  backfillAssignmentVersions(state.sectionId, snap.docs.map((d) => d.id)); // not awaited - background, once per section
  // Materials aren't graded activities - keep them out of the Written/
  // Performance points overview.
  renderActivitiesSummary(snap.docs.map((d) => ({ ...d.data(), id: d.id })).filter((a) => a.type !== "material"));
  const list = el("assignments-list");
  list.innerHTML = "";
  const assignmentTitles = new Map(); // id -> title, for the delete-confirm prompt below
  const assignmentData = new Map();   // id -> full data, for the Share-to-group button

  // Group by lesson/topic so a long section reads as a short list of
  // collapsible topics instead of one tall stack of cards. Newest first, both
  // ways: items within a lesson by createdAt descending, and lessons by their
  // newest item - so this week's work is always on top. (Docs with no
  // createdAt count as 0 and sink to the bottom.)
  const toMs = (v) => Number(v?.toMillis ? v.toMillis() : v) || 0; // number or Firestore Timestamp
  const byLesson = new Map();
  const quizDocs = []; // quizzes live in their own group, not mixed into lessons
  snap.docs
    .slice()
    .sort((x, y) => toMs(y.data().createdAt) - toMs(x.data().createdAt))
    .forEach((d) => {
      if (d.data().allowedFileTypes === "quiz" && d.data().type !== "material") { quizDocs.push(d); return; }
      const lesson = (d.data().lesson || "").trim() || "General";
      if (!byLesson.has(lesson)) byLesson.set(lesson, []);
      byLesson.get(lesson).push(d);
    });
  // Map keeps insertion order, and items were inserted newest-first, so each
  // lesson's first-seen position already ranks it by its newest item. A
  // section with automatic order lists them by week and day instead.
  const newestLesson = byLesson.keys().next().value;
  const orderedLessons = state.autoOrder
    ? sortTopics(byFirstPost(byLesson, (d) => d.data().createdAt), state.topics)
    : [...byLesson.keys()];

  // Only the newest lesson starts open; the teacher's own open/close choices
  // are remembered per section in localStorage (per-browser convenience only -
  // blocked storage just falls back to the default).
  const openKey = `assignGroupsOpen:${state.sectionId}`;
  let openState = {};
  try { openState = JSON.parse(localStorage.getItem(openKey)) || {}; } catch { /* storage blocked */ }
  const saveOpenState = () => {
    try { localStorage.setItem(openKey, JSON.stringify(openState)); } catch { /* storage full/blocked */ }
  };

  if (snap.empty) list.innerHTML = '<p class="muted">No assignments or materials yet — add one above.</p>';

  // Compact row: type badge + title + one meta line + pending chip on the
  // left, ONE primary action on the right, and the rest (Share / Copy /
  // Delete) folded into a "⋯" menu - replaces the old four-button wall.
  // Teacher-entered text is escaped (escAttr) everywhere it's interpolated.
  const rowHtml = (d) => {
    const a = d.data();
    const isMaterial = a.type === "material";
    const isQuiz = !isMaterial && a.allowedFileTypes === "quiz";
    const printUrl = toPrintUrl(a.instructionsLink);
    const links = [
      isHttpUrl(a.instructionsLink) ? `<a class="chip chip-link" href="${escAttr(a.instructionsLink)}" target="_blank" rel="noopener">${isMaterial ? "Material file" : "Instructions file"}</a>` : "",
      printUrl ? `<a class="chip chip-link" href="${escAttr(printUrl)}" target="_blank" rel="noopener" title="Opens a print-ready view. Click the printer icon or press Ctrl+P.">&#128424; Print</a>` : "",
      !isMaterial && isHttpUrl(a.uploadFolderLink) ? `<a class="chip chip-link" href="${escAttr(a.uploadFolderLink)}" target="_blank" rel="noopener">Upload folder</a>` : "",
    ].join("");
    const meta = isMaterial
      ? "Reading material · not graded"
      : [a.dueDate ? `Due ${escAttr(a.dueDate)}` : "No due date",
         a.totalPoints !== undefined && a.totalPoints !== "" ? `${escAttr(a.totalPoints)} pts` : "",
         isQuiz ? `${quizSizeLabel(a)} · ${escAttr(a.quiz?.secondsPerItem || 60)}s each`
           : a.allowedFileTypes ? escAttr(a.allowedFileTypes) : ""].filter(Boolean).join(" · ");
    return `
      <div class="assign-row">
        <div class="assign-main">
          <div class="assign-title">
            <span class="chip ${isMaterial ? "chip-material" : "chip-todo"}">${isMaterial ? "&#128196; Material" : isQuiz ? "&#128221; Quiz" : "&#9998; Assignment"}</span>
            <strong>${escAttr(a.title || "(untitled)")}</strong>
            ${isMaterial ? "" : `<span data-assign-pending="${escAttr(d.id)}"></span>`}
          </div>
          <div class="muted assign-meta">${meta}</div>
          ${a.instructions ? `<p class="muted assign-desc">${escAttr(a.instructions)}</p>` : ""}
          ${links ? `<div class="assign-links">${links}</div>` : ""}
        </div>
        <div class="assign-actions">
          <button type="button" data-open="${escAttr(d.id)}">${isMaterial ? "Open" : isQuiz ? "Open results" : "Open submissions"}</button>
          <details class="menu">
            <summary aria-label="More actions" title="More actions">&#8943;</summary>
            <div class="menu-panel">
              <button type="button" data-share="${escAttr(d.id)}">&#128227; Share to group</button>
              <button type="button" data-copy="${escAttr(d.id)}">&#10697; Copy announcement</button>
              <button type="button" data-email-class="${escAttr(d.id)}">&#9993; Email class (Gmail)</button>
              <button type="button" class="menu-danger" data-delete-assignment="${escAttr(d.id)}">Delete ${isMaterial ? "material" : isQuiz ? "quiz" : "assignment"}</button>
            </div>
          </details>
        </div>
      </div>`;
  };

  if (quizDocs.length) {
    quizDocs.forEach((d) => { assignmentTitles.set(d.id, d.data().title); assignmentData.set(d.id, d.data()); });
    const qGroup = document.createElement("details");
    qGroup.className = "card assign-group";
    qGroup.open = typeof openState["__quizzes"] === "boolean" ? openState["__quizzes"] : true;
    qGroup.innerHTML = `
      <summary class="assign-group-head">
        <strong class="assign-group-name">&#128221; Quizzes</strong>
        <span class="muted">${quizDocs.length} quiz${quizDocs.length === 1 ? "" : "zes"}</span>
      </summary>
      ${quizDocs.map(rowHtml).join("")}`;
    qGroup.querySelector("summary").addEventListener("click", () => {
      openState["__quizzes"] = !qGroup.open;
      saveOpenState();
    });
    list.appendChild(qGroup);
  }

  orderedLessons.forEach((lesson) => {
    const docs = byLesson.get(lesson);
    docs.forEach((d) => { assignmentTitles.set(d.id, d.data().title); assignmentData.set(d.id, d.data()); });
    const graded = docs.filter((d) => d.data().type !== "material").length;
    const group = document.createElement("details");
    group.className = "card assign-group";
    group.open = typeof openState[lesson] === "boolean" ? openState[lesson] : lesson === newestLesson;
    group.innerHTML = `
      <summary class="assign-group-head">
        <strong class="assign-group-name">${escAttr(lesson)}</strong>
        <span class="muted">${graded} assignment${graded === 1 ? "" : "s"} · ${docs.length - graded} material${docs.length - graded === 1 ? "" : "s"}</span>
      </summary>
      ${docs.map(rowHtml).join("")}`;
    // Record only the teacher's own clicks (a summary click fires before the
    // toggle, so the new state is !open). Not the "toggle" event - that also
    // fires for the default open set above, which would pin today's newest
    // lesson open forever.
    group.querySelector("summary").addEventListener("click", () => {
      openState[lesson] = !group.open;
      saveOpenState();
    });
    list.appendChild(group);
  });
  const badgeSubjectId = state.subjectId, badgeSectionId = state.sectionId;
  getPendingCounts()
    .then((counts) => {
      if (assignmentsLoadId !== assignmentsRenderSeq) return; // list re-rendered since
      list.querySelectorAll("[data-assign-pending]").forEach((slot) => {
        const id = slot.dataset.assignPending;
        slot.innerHTML = pendingBadge(counts.byAssignment.get(id), `${badgeSubjectId}|${badgeSectionId}|${id}`);
      });
    })
    .catch((err) => console.error("assignment pending-badge rollup failed (badges only):", err));
  // Bulk-deadline picker: one checkbox per graded assignment in this section
  // (materials excluded - they have no due date). Rebuilt on every load so it
  // always mirrors the current assignment set.
  renderBulkDueList(snap.docs.filter((d) => d.data().type !== "material"));

  list.querySelectorAll("[data-open]").forEach((b) =>
    b.addEventListener("click", () => openAssignment(b.dataset.open)));
  list.querySelectorAll("[data-share]").forEach((b) =>
    b.addEventListener("click", () => shareAnnouncement(buildAssignmentAnnouncement(assignmentData.get(b.dataset.share)))));
  list.querySelectorAll("[data-copy]").forEach((b) =>
    b.addEventListener("click", () => copyAnnouncement(buildAssignmentAnnouncement(assignmentData.get(b.dataset.copy)))));
  list.querySelectorAll("[data-email-class]").forEach((b) =>
    b.addEventListener("click", () => {
      b.closest("details.menu")?.removeAttribute("open");
      emailClass(assignmentData.get(b.dataset.emailClass)).catch((err) => {
        console.error(err);
        alert("Couldn't load the class emails - try Refresh.");
      });
    }));
  list.querySelectorAll("[data-delete-assignment]").forEach((b) =>
    b.addEventListener("click", async () => {
      b.closest("details.menu")?.removeAttribute("open");
      const ok = confirmByTyping(
        "Delete this assignment? This also deletes every submission already made for it.",
        assignmentTitles.get(b.dataset.deleteAssignment) || ""
      );
      if (!ok) return;
      const done = await runGuarded(b, "Couldn't delete the assignment. Please try again.", async () => {
        await cascadeDeleteAssignment(b.dataset.deleteAssignment);
        await touchSection(state.sectionId, { deleted: [b.dataset.deleteAssignment] });
      });
      if (!done) return;
      toast("Deleted.");
      loadAssignments();
    }));
}

// ---------- Quiz builder (Quiz assignments) ----------
// Teacher types a topic, Gemini drafts 5-20 items (js/gemini.js
// generateQuiz), and the teacher reviews/edits every item before saving.
// The questions go to quizItems/{assignmentId} and the answer key to
// quizKeys/{assignmentId}; the assignment keeps only the quiz settings and
// item count. Pure helpers live in js/quiz.js.
const quizBuilders = new Map(); // host element id -> builder

// locked: students have already started this quiz (edit view) - their saved
// answers are original choice indexes, so answer positions must not move.
function mountQuizBuilder(hostId, { items = [], secondsPerItem = 60, topic = "", drawCount = 0, requireApp = false, locked = false } = {}) {
  const host = el(hostId);
  const b = { items: items.map((it) => ({ ...it, choices: it.choices ? [...it.choices] : undefined })), secondsPerItem, drawCount: Number(drawCount) || 0, requireApp: !!requireApp, locked: !!locked };
  quizBuilders.set(hostId, b);
  const secOpts = [20, 30, 45, 60, 90, 120]
    .map((n) => `<option value="${n}" ${n === Number(secondsPerItem) ? "selected" : ""}>${n} seconds</option>`).join("");
  const countOpts = Array.from({ length: QUIZ_MAX_ITEMS - QUIZ_MIN_ITEMS + 1 }, (_, i) => i + QUIZ_MIN_ITEMS)
    .map((n) => `<option value="${n}" ${n === 10 ? "selected" : ""}>${n} items</option>`).join("");
  host.innerHTML = `
    <div class="quiz-builder card">
      <strong>Quiz questions</strong>
      <p class="muted" style="margin-top:0.25rem;">Students answer one item at a time with a timer, can't go back, can't copy the text, and leaving the screen is recorded for you. Correct answers are never sent to students.</p>
      <div class="qb-grid">
        <div><label>Time per item</label><select class="qb-seconds">${secOpts}</select></div>
        <div><label>Each student gets</label><select class="qb-draw"></select></div>
      </div>
      <label class="qb-check"><input type="checkbox" class="qb-require-app" ${b.requireApp ? "checked" : ""} /> Android students must use the Class Submissions app (blocks screenshots during the quiz)</label>
      <p class="muted qb-draw-hint">Question bank: write more items than each student gets - everyone receives a different random set, so a shared screenshot only covers part of the quiz.</p>
      <details class="qb-ai" ${b.items.length ? "" : "open"}>
        <summary><strong>&#10024; Draft questions with AI</strong></summary>
        <label>&#128196; Make the quiz from my lesson file (PDF or PowerPoint .pptx) - optional</label>
        <div class="qb-file-row">
          <input type="file" class="qb-file" accept=".pdf,.pptx,application/pdf,application/vnd.openxmlformats-officedocument.presentationml.presentation" />
          <button type="button" class="secondary qb-file-clear hidden" title="Remove the lesson file">&#10005; Remove</button>
        </div>
        <p class="muted qb-file-status" style="margin:0.25rem 0 0;">Read in your browser only - the file isn't uploaded or saved.</p>
        <label class="qb-topic-label">Topic (what the quiz should cover - paste the lesson's key points for better items)</label>
        <textarea class="qb-topic" rows="3" placeholder="e.g. Cybersecurity: phishing, malware, strong passwords, two-factor authentication">${escAttr(topic)}</textarea>
        <div class="qb-grid">
          <div><label>How many</label><select class="qb-count">${countOpts}</select></div>
          <div><label>Grade level</label><select class="qb-grade"><option>10</option><option selected>11</option><option>12</option></select></div>
        </div>
        <label>Item types</label>
        <div class="qb-types">
          ${Object.entries(QUIZ_TYPES).map(([k, v]) => `<label class="qb-check"><input type="checkbox" value="${k}" ${k !== "id" ? "checked" : ""} /> ${v}</label>`).join("")}
        </div>
        <label class="qb-check"><input type="checkbox" class="qb-append" ${b.items.length ? "checked" : ""} /> Add to the items below (build a bigger question bank) instead of replacing them</label>
        <button type="button" class="qb-generate">&#10024; Generate</button>
        <p class="qb-status muted"></p>
      </details>
      <ol class="qb-items"></ol>
      <p class="qb-pattern-warn status-pending hidden"></p>
      <button type="button" class="secondary qb-add">+ Add item</button>
      <button type="button" class="secondary qb-spread" ${b.locked ? 'disabled title="Students have already started this quiz - answer positions can\'t be moved now."' : 'title="Move the correct answers so they are spread evenly over A, B, C and D"'}>&#128256; Spread answers A–D</button>
      <span class="muted qb-count-label"></span>
      ${b.locked ? '<p class="muted">Students have already started this quiz - answer positions can\'t be moved now (their saved answers would be marked wrong).</p>' : ""}
    </div>`;

  // Whole-quiz answer pattern (answerPatternWarning in js/quiz.js).
  const refreshPattern = () => {
    const box = host.querySelector(".qb-pattern-warn");
    const w = answerPatternWarning(b.items);
    box.textContent = w ? "\u26A0 " + w : "";
    box.classList.toggle("hidden", !w);
  };

  const list = host.querySelector(".qb-items");
  const render = () => {
    list.innerHTML = b.items.map((it, i) => quizItemEditorHtml(it, i)).join("");
    // "Each student gets": All, or a bank draw of 5..min(20, bank-1).
    const n = b.items.length;
    const maxDraw = Math.min(QUIZ_MAX_ITEMS, n - 1);
    if (b.drawCount && (b.drawCount > maxDraw || b.drawCount < QUIZ_MIN_ITEMS)) b.drawCount = 0;
    const drawOpts = [`<option value="0">All ${n} items</option>`];
    for (let k = QUIZ_MIN_ITEMS; k <= maxDraw; k++) {
      drawOpts.push(`<option value="${k}" ${k === b.drawCount ? "selected" : ""}>${k} random items</option>`);
    }
    host.querySelector(".qb-draw").innerHTML = drawOpts.join("");
    const per = b.drawCount || n;
    host.querySelector(".qb-count-label").textContent = b.drawCount
      ? ` ${n} items in the bank · each student gets ${per} random items = ${per} point(s).`
      : ` ${n} item(s) = ${n} point(s). Need ${QUIZ_MIN_ITEMS}-${QUIZ_MAX_ITEMS} (or up to ${QUIZ_MAX_BANK} with "Each student gets").`;
    refreshPattern();
  };
  render();
  host.querySelector(".qb-spread").addEventListener("click", () => {
    if (b.locked) return;
    b.items = balanceAnswerPositions(b.items);
    render();
  });

  host.querySelector(".qb-seconds").addEventListener("change", (e) => { b.secondsPerItem = Number(e.target.value); });
  host.querySelector(".qb-require-app").addEventListener("change", (e) => { b.requireApp = e.target.checked; });
  host.querySelector(".qb-draw").addEventListener("change", (e) => { b.drawCount = Number(e.target.value) || 0; render(); });
  host.querySelector(".qb-add").addEventListener("click", () => {
    if (b.items.length >= QUIZ_MAX_BANK) { alert(`A quiz can have at most ${QUIZ_MAX_BANK} items.`); return; }
    b.items.push({ id: newItemId(), type: "mc", prompt: "", choices: ["", "", "", ""], answer: 0 });
    render();
    list.lastElementChild?.querySelector("textarea")?.focus();
  });

  // Every edit writes straight into b.items (no re-render, so focus stays put);
  // only structural changes (type switch, delete) re-render.
  list.addEventListener("input", (e) => {
    const li = e.target.closest("[data-qi]");
    if (!li) return;
    const it = b.items[Number(li.dataset.qi)];
    const f = e.target.dataset.f;
    if (f === "prompt") it.prompt = e.target.value;
    else if (f === "choice") { it.choices[Number(e.target.dataset.c)] = e.target.value; refreshLengthWarn(li, it); }
    else if (f === "accepted") it.answer = splitAccepted(e.target.value);
  });
  list.addEventListener("change", (e) => {
    const li = e.target.closest("[data-qi]");
    if (!li) return;
    const it = b.items[Number(li.dataset.qi)];
    const f = e.target.dataset.f;
    if (f === "type") {
      it.type = e.target.value;
      if (it.type === "mc") { it.choices = it.choices || ["", "", "", ""]; it.answer = 0; }
      if (it.type === "tf") { it.answer = true; }
      if (it.type === "id") { it.answer = []; }
      render();
    } else if (f === "mc-answer") { it.answer = Number(e.target.value); refreshLengthWarn(li, it); refreshPattern(); }
    else if (f === "tf-answer") { it.answer = e.target.value === "true"; refreshPattern(); }
  });
  list.addEventListener("click", (e) => {
    const del = e.target.closest("[data-qdel]");
    if (!del) return;
    b.items.splice(Number(del.dataset.qdel), 1);
    render();
  });

  // Lesson file -> text (js/lesson-text.js), kept in memory on the builder
  // only; generateQuiz() then drafts every item from it.
  const fileInput = host.querySelector(".qb-file");
  const fileStatus = host.querySelector(".qb-file-status");
  const fileClear = host.querySelector(".qb-file-clear");
  const topicLabel = host.querySelector(".qb-topic-label");
  const topicLabelText = topicLabel.textContent;
  const clearLessonFile = (msg) => {
    b.sourceText = "";
    fileInput.value = "";
    fileClear.classList.add("hidden");
    topicLabel.textContent = topicLabelText;
    fileStatus.textContent = msg || "Read in your browser only - the file isn't uploaded or saved.";
  };
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file) { clearLessonFile(); return; }
    b.sourceText = "";
    fileStatus.textContent = `Reading ${file.name}...`;
    try {
      const r = await extractLessonText(file, { loadJSZip: () => loadScriptOnce(JSZIP_CDN_URL).then(() => window.JSZip) });
      b.sourceText = r.text;
      fileClear.classList.remove("hidden");
      topicLabel.textContent = "Topic (optional - the AI uses your lesson file; add a focus here if you want)";
      fileStatus.textContent = `Read ${r.units} ${r.kind === "pdf" ? "page" : "slide"}${r.units === 1 ? "" : "s"}, about ${r.words.toLocaleString()} words ✓ - questions will come from this file.${r.trimmed ? " (Long file - the AI reads a shortened version of each " + (r.kind === "pdf" ? "page" : "slide") + ".)" : ""}`;
    } catch (err) {
      clearLessonFile(err.message);
    }
  });
  fileClear.addEventListener("click", () => clearLessonFile());

  host.querySelector(".qb-generate").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const status = host.querySelector(".qb-status");
    const types = [...host.querySelectorAll(".qb-types input:checked")].map((c) => c.value);
    const count = Number(host.querySelector(".qb-count").value);
    const append = host.querySelector(".qb-append").checked && b.items.length > 0;
    if (append && b.items.length + count > QUIZ_MAX_BANK) {
      alert(`The bank can hold at most ${QUIZ_MAX_BANK} items - you have ${b.items.length}. Draft ${QUIZ_MAX_BANK - b.items.length} or fewer.`);
      return;
    }
    if (!append && b.items.length && !confirm(`Replace the ${b.items.length} item(s) below with new AI drafts?`)) return;
    btn.disabled = true;
    status.textContent = "Drafting questions... (10-30 seconds)";
    try {
      const raw = await generateQuiz({
        topic: host.querySelector(".qb-topic").value,
        sourceText: b.sourceText || "",
        count,
        types,
        gradeLevel: host.querySelector(".qb-grade").value,
        avoid: append ? b.items.map((it) => it.prompt) : [],
      });
      // AI drafts nearly always put the right answer at A - spread the NEW
      // items over A-D (existing items are left alone).
      const items = balanceAnswerPositions(parseGeneratedQuiz(raw).slice(0, append ? QUIZ_MAX_BANK - b.items.length : QUIZ_MAX_ITEMS));
      if (items.length === 0) throw new Error("The AI didn't return usable items - try again or reword the topic.");
      b.items = append ? [...b.items, ...items] : items;
      host.querySelector(".qb-append").checked = true;
      render();
      status.textContent = `Drafted ${items.length} item(s)${append ? ` (bank now ${b.items.length})` : ""}. Read each one and fix anything wrong before saving - the AI can make mistakes.`;
    } catch (err) {
      status.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });
  return b;
}

// "Longest choice = right answer" tell (choiceLengthWarning in js/quiz.js).
function lengthWarnHtml(it) {
  const w = choiceLengthWarning(it.choices, it.answer);
  return `<p class="qb-len-warn status-pending${w ? "" : " hidden"}">${w ? "&#9888; " + w : ""}</p>`;
}
function refreshLengthWarn(li, it) {
  const box = li.querySelector(".qb-len-warn");
  if (box) box.outerHTML = lengthWarnHtml(it);
}

function quizItemEditorHtml(it, i) {
  const typeSel = `<select data-f="type" class="qb-type">${Object.entries(QUIZ_TYPES)
    .map(([k, v]) => `<option value="${k}" ${k === it.type ? "selected" : ""}>${v}</option>`).join("")}</select>`;
  let answerHtml = "";
  if (it.type === "mc") {
    answerHtml = `<div class="muted">Choices - tick the correct one:</div>` + (it.choices || ["", "", "", ""]).map((c, ci) => `
      <div class="qb-choice">
        <input type="radio" name="qb-ans-${escAttr(it.id)}" data-f="mc-answer" value="${ci}" ${Number(it.answer) === ci ? "checked" : ""} title="Correct answer" />
        <span class="qb-letter">${"ABCD"[ci]}</span>
        <input data-f="choice" data-c="${ci}" value="${escAttr(c)}" placeholder="Choice ${"ABCD"[ci]}" />
      </div>`).join("") + lengthWarnHtml(it);
  } else if (it.type === "tf") {
    answerHtml = `<div class="qb-tf muted">Answer:
      <label class="qb-check"><input type="radio" name="qb-ans-${escAttr(it.id)}" data-f="tf-answer" value="true" ${it.answer === true ? "checked" : ""} /> True</label>
      <label class="qb-check"><input type="radio" name="qb-ans-${escAttr(it.id)}" data-f="tf-answer" value="false" ${it.answer === false ? "checked" : ""} /> False</label></div>`;
  } else {
    answerHtml = `<label>Accepted answers (separate alternates with ; - spelling of spaces, capitals and dashes doesn't matter)</label>
      <input data-f="accepted" value="${escAttr((it.answer || []).join("; "))}" placeholder="e.g. CPU; central processing unit" />`;
  }
  return `<li data-qi="${i}" class="qb-item">
    <div class="qb-item-head"><strong>Item ${i + 1}</strong> ${typeSel}
      <button type="button" class="danger qb-del" data-qdel="${i}" title="Delete item" aria-label="Delete item">&#10005;</button></div>
    <textarea data-f="prompt" rows="2" placeholder="Question">${escAttr(it.prompt || "")}</textarea>
    ${answerHtml}
  </li>`;
}

// Show/hide the builder + total-points box to match the type dropdown.
// `prefix` is "" (create form) or "edit-" (edit form).
function syncQuizBuilderVisibility(prefix) {
  const isQuiz = el(`${prefix}assignment-filetype`).value === "quiz";
  const hostId = `${prefix}assignment-quiz-builder`;
  const host = el(hostId);
  const form = el(prefix ? "edit-assignment-form" : "add-assignment-form");
  const isAssignment = form.dataset.type !== "material";
  host.classList.toggle("hidden", !isQuiz || !isAssignment);
  el(`${prefix}assignment-points-wrap`).classList.toggle("hidden", isQuiz && isAssignment);
  el(`${prefix}assignment-total-points`).required = isAssignment && !isQuiz;
  if (isQuiz && isAssignment && !quizBuilders.has(hostId)) {
    mountQuizBuilder(hostId, { topic: el(`${prefix}assignment-title`).value });
  }
  const isCode = el(`${prefix}assignment-filetype`).value === "code";
  el(`${prefix}assignment-code-wrap`).classList.toggle("hidden", !(isCode && isAssignment));
}

// Code assignments carry their language + optional starter code; other types
// carry neither (so switching away from Code doesn't leave stale fields).
function codeFields(prefix, filetype) {
  if (filetype !== "code") return { codeLang: deleteField(), starterCode: deleteField() };
  return {
    codeLang: el(`${prefix}assignment-codelang`).value,
    starterCode: el(`${prefix}assignment-starter`).value.replace(/\s+$/, ""),
  };
}
el("assignment-filetype").addEventListener("change", () => syncQuizBuilderVisibility(""));
el("edit-assignment-filetype").addEventListener("change", () => syncQuizBuilderVisibility("edit-"));

function resetQuizBuilder(hostId) {
  quizBuilders.delete(hostId);
  el(hostId).innerHTML = "";
}

// Reads + validates a builder. Returns { quiz, answers, totalPoints } or null
// (after alerting) when the quiz isn't ready to save.
function readQuizBuilder(hostId) {
  const b = quizBuilders.get(hostId);
  const items = b ? b.items : [];
  const problem = validateQuizItems(items);
  if (problem) { alert(problem); return null; }
  if (!b.drawCount && items.length > QUIZ_MAX_ITEMS) {
    alert(`Each student can get at most ${QUIZ_MAX_ITEMS} items. With ${items.length} items, set "Each student gets" to how many random items each student should answer.`);
    return null;
  }
  const longest = countChoiceLengthWarnings(items);
  if (longest && !confirm(`${longest} item(s) have the correct answer as the longest choice - students may guess them. Save anyway?`)) return null;
  // MC answers bunched on one letter: offer to spread them (never once
  // students have started - see mountQuizBuilder's locked).
  const pattern = answerPatternWarning(items);
  if (pattern && !b.locked && /multiple-choice/.test(pattern)
    && confirm(`${pattern}\n\nSpread the answers over A–D now? (Cancel saves as it is.)`)) {
    b.items = balanceAnswerPositions(b.items);
  }
  const { questions, answers } = splitQuiz(b.items);
  return {
    // The assignment keeps what cards and timers need; the questions go to
    // quizItems.
    quiz: { secondsPerItem: b.secondsPerItem || 60, oneWay: true, drawCount: b.drawCount || 0, requireApp: !!b.requireApp, questionCount: questions.length },
    questions,
    answers,
    // A bank draw is what each student actually answers (and is scored on).
    totalPoints: b.drawCount || questions.length,
  };
}

// Pick-type-first create flow (Google Classroom-style): choosing a type
// reveals the form with only the fields that type needs, so it's not a wall
// of inputs. A Material is read-only reference content - no points, no due
// date, no submissions - so it hides every graded-only field.
// "quiz" is a graded assignment whose link type is locked to Quiz - it gets
// its own button so teachers don't have to find it in the link-type dropdown.
function setCreateType(type) {
  const form = el("add-assignment-form");
  const isAssignment = type !== "material";
  const isQuiz = type === "quiz";
  form.dataset.type = isAssignment ? "assignment" : "material";
  const filetype = el("assignment-filetype");
  if (isQuiz) filetype.value = "quiz";
  else if (filetype.value === "quiz") filetype.value = "document";
  el("assignment-filetype-wrap").classList.toggle("hidden", isQuiz);
  form.querySelectorAll(".not-quiz").forEach((n) => n.classList.toggle("hidden", isQuiz));
  el("create-type-choice").classList.add("hidden");
  form.classList.remove("hidden");
  form.querySelectorAll(".assignment-only").forEach((n) => n.classList.toggle("hidden", !isAssignment));
  // A hidden `required` field silently blocks form submit - only require
  // points for a graded assignment.
  el("assignment-total-points").required = isAssignment;
  el("create-type-label").textContent = isQuiz ? "Quiz" : isAssignment ? "Assignment" : "Material";
  el("create-submit-btn").textContent = isQuiz ? "Add quiz" : isAssignment ? "Add assignment" : "Add material";
  syncQuizBuilderVisibility("");
}
function resetCreateType() {
  const form = el("add-assignment-form");
  form.reset();
  resetQuizBuilder("assignment-quiz-builder");
  syncQuizBuilderVisibility("");
  el("bank-week").innerHTML = ""; el("bank-activity").innerHTML = "";
  el("bank-week").disabled = el("bank-activity").disabled = el("bank-use").disabled = true;
  el("bank-competency").textContent = "";
  el("bank-picker").open = false;
  planDayPicked = false;
  fillPlanDaySelect("assignment", "");
  form.classList.add("hidden");
  el("create-type-choice").classList.remove("hidden");
}
document.querySelectorAll("[data-create-type]").forEach((b) =>
  b.addEventListener("click", () => setCreateType(b.dataset.createType)));
el("create-type-change").addEventListener("click", resetCreateType);

// Activity Bank: fills the add-assignment form from a ready BOW activity. It
// never saves - the teacher reviews and presses Add, so the normal create path
// (touchSection, notifications) runs unchanged.
let bankEntries = [];
el("bank-subject").addEventListener("change", async () => {
  const subject = el("bank-subject").value;
  el("bank-week").innerHTML = ""; el("bank-activity").innerHTML = "";
  el("bank-week").disabled = el("bank-activity").disabled = el("bank-use").disabled = true;
  el("bank-competency").textContent = "";
  if (!subject) return;
  try { bankEntries = await loadBank(subject); }
  catch (err) { alert(err.message); return; }
  el("bank-week").innerHTML = `<option value="">Choose...</option>` +
    weeksOf(bankEntries).map((w) => `<option value="${w}">Week ${w}</option>`).join("");
  el("bank-week").disabled = false;
});
el("bank-week").addEventListener("change", () => {
  const week = Number(el("bank-week").value);
  const list = bankEntries.filter((e) => e.week === week);
  el("bank-activity").innerHTML = `<option value="">Choose...</option>` +
    list.map((e) => `<option value="${escAttr(e.id)}">${escAttr(e.title)}</option>`).join("");
  el("bank-activity").disabled = !list.length;
  el("bank-use").disabled = true;
  el("bank-competency").textContent = "";
});
el("bank-activity").addEventListener("change", () => {
  const entry = bankEntries.find((e) => e.id === el("bank-activity").value);
  el("bank-competency").textContent = entry ? `Competency: ${entry.competency}` : "";
  el("bank-use").disabled = !entry;
});
el("bank-use").addEventListener("click", () => {
  const entry = bankEntries.find((e) => e.id === el("bank-activity").value);
  if (!entry) return;
  const f = toAssignmentFields(entry);
  el("assignment-title").value = f.title;
  el("assignment-instructions").value = f.instructions;
  el("assignment-filetype").value = f.allowedFileTypes;
  el("assignment-total-points").value = f.totalPoints;
  el("assignment-component").value = f.component;
  if (f.codeLang) {
    el("assignment-codelang").value = f.codeLang;
    el("assignment-starter").value = f.starterCode;
  } else {
    el("assignment-codelang").value = "java";
    el("assignment-starter").value = "";
  }
  syncQuizBuilderVisibility("");
  el("bank-picker").open = false;
  toast("Filled in - check the details, set a due date, then add it.");
});

el("add-assignment-form").addEventListener("submit", async (e) => {
  e.preventDefault();

  const type = e.target.dataset.type === "material" ? "material" : "assignment";
  const title = el("assignment-title").value.trim();
  const dueDate = type === "assignment" ? el("assignment-due").value : "";
  const base = {
    subjectId: state.subjectId,
    sectionId: state.sectionId,
    title,
    type,
    lesson: el("assignment-lesson").value.trim(),
    instructions: el("assignment-instructions").value.trim(),
    instructionsLink: el("assignment-instructions-link").value.trim(),
    allowDownload: el("assignment-allow-download").checked,
    protectFile: el("assignment-protect-file").checked,
    createdAt: Date.now(),
    ownerEmail: state.viewAsEmail,
  };
  if (state.plan && el("assignment-plan-day").value) base.planDay = el("assignment-plan-day").value;
  // A material stores only the fields above; graded fields are omitted, which
  // is what makes every submission/gradebook path skip it automatically.
  const payload = type === "material" ? base : {
    ...base,
    uploadFolderLink: el("assignment-upload-link").value.trim(),
    component: el("assignment-component").value,
    dueDate,
    allowedFileTypes: el("assignment-filetype").value,
    totalPoints: Number(el("assignment-total-points").value) || 0,
    rubricReferenceLink: el("assignment-rubric-link").value.trim(),
  };
  if (payload.allowedFileTypes === "code") Object.assign(payload, codeFields("", "code"));
  const quizData = payload.allowedFileTypes === "quiz" ? readQuizBuilder("assignment-quiz-builder") : null;
  if (payload.allowedFileTypes === "quiz") {
    if (!quizData) return;
    payload.quiz = quizData.quiz;
    payload.totalPoints = quizData.totalPoints;
  }
  // Disable the submit button across the awaits so a double-click can't create
  // the same assignment twice.
  const submitBtn = e.target.querySelector('button[type="submit"]');
  if (submitBtn && submitBtn.disabled) return;
  if (submitBtn) submitBtn.disabled = true;
  try {
    let ref;
    if (quizData) {
      // The quiz, its answer key and its questions are saved together.
      ref = doc(collection(db, "assignments"));
      const batch = writeBatch(db);
      batch.set(ref, payload);
      batch.set(doc(db, "quizKeys", ref.id), { assignmentId: ref.id, ownerEmail: state.viewAsEmail, answers: quizData.answers, v: 2 });
      batch.set(doc(db, "quizItems", ref.id), { ownerEmail: state.viewAsEmail, questions: quizData.questions });
      await batch.commit();
    } else {
      ref = await addDoc(collection(db, "assignments"), payload);
    }
    await touchSection(payload.sectionId, { changed: [ref.id] });
    resetCreateType();
    loadAssignments();
    if (type === "material") { toast("Material added."); return; }
    await notifyOnAssignmentCreate(payload);
  } catch (err) {
    console.error(err);
    alert("Couldn't add it: " + (err && err.message ? err.message : "please try again."));
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

// Bulk-set one due date across the assignments the teacher ticks in the open
// section - so a whole batch closes on the same day without editing each one.
// Teacher picks exactly which assignments, instead of the old coarse "all
// Written / all Performance" split (confusing for a low-tech teacher).
function renderBulkDueList(docs) {
  const container = el("bulk-due-list");
  if (!container) return;
  el("bulk-due-all").checked = false;
  const owned = docs.filter((d) => ownedByViewAs(d.data()));
  if (owned.length === 0) {
    container.innerHTML = '<p class="muted">No assignments in this section yet.</p>';
    return;
  }
  container.innerHTML = owned.map((d) => {
    const a = d.data();
    const comp = a.component === "performance" ? "Performance Task" : "Written";
    return `<label style="display:flex; align-items:center; gap:0.4rem; font-weight:normal;">
      <input type="checkbox" class="bulk-due-cb" value="${escAttr(d.id)}" style="width:auto;" />
      ${escAttr(a.title)} <span class="muted">(${comp}${a.dueDate ? ` — due ${escAttr(a.dueDate)}` : ""})</span>
    </label>`;
  }).join("");
}

el("bulk-due-all").addEventListener("change", (e) => {
  el("bulk-due-list").querySelectorAll(".bulk-due-cb").forEach((cb) => { cb.checked = e.target.checked; });
});

el("bulk-due-apply").addEventListener("click", async () => {
  const date = el("bulk-due-date").value;
  const statusEl = el("bulk-due-status");
  statusEl.classList.remove("hidden");
  if (!date) { statusEl.textContent = "Pick a due date first."; return; }

  const ids = Array.from(el("bulk-due-list").querySelectorAll(".bulk-due-cb:checked")).map((cb) => cb.value);
  if (ids.length === 0) { statusEl.textContent = "Tick at least one assignment first."; return; }
  if (!confirm(`Set due date to ${date} for ${ids.length} assignment(s)?`)) return;

  statusEl.textContent = "Applying...";
  // allSettled: one failed write must not hide which others did save, and
  // touchSection must only be told about the ids that actually changed.
  const results = await Promise.allSettled(ids.map((id) => updateDoc(doc(db, "assignments", id), { dueDate: date })));
  const okIds = ids.filter((_, i) => results[i].status === "fulfilled");
  const failed = ids.length - okIds.length;
  if (okIds.length) await touchSection(state.sectionId, { changed: okIds }).catch((err) => console.error(err));
  statusEl.textContent = failed
    ? `Set ${date} on ${okIds.length} of ${ids.length} assignment(s). ${failed} could not be saved - tick them and try again.`
    : `Set ${date} on ${ids.length} assignment(s).`;
  loadAssignments();
});

// Assignments have no separate draft/publish step - creating one *is*
// releasing it - so this is the release notify point. Silently does
// nothing if the teacher hasn't saved an EmailJS config in Settings.
async function notifyOnAssignmentCreate(a) {
  const { title, dueDate } = a;
  // No EmailJS set up: offer the zero-setup Gmail compose path instead, as a
  // real link the teacher taps (window.open here, after the awaits, would be
  // pop-up blocked - the submit click's user activation has expired).
  if (!getEmailConfig().serviceId) {
    const built = await buildEmailClassUrl(a).catch((err) => { console.error(err); return null; });
    showEmailClassPrompt(built);
    return;
  }

  const enrollSnap = await getDocs(ownerScopedQuery("enrollments", where("sectionId", "==", state.sectionId)));
  const students = enrollSnap.docs
    .filter((d) => ownedByViewAs(d.data()))
    .map((d) => ({ name: d.data().studentName, email: d.data().studentEmail || "" }));

  if (students.length === 0) { alert("Assignment added."); return; }
  if (!confirm(`Assignment added. Notify ${students.length} enrolled student(s) by email?`)) return;

  const { sent, failed } = await notifySection({
    students,
    subjectName: state.subjectName || "",
    sectionName: el("section-view-name").textContent || "",
    assignmentTitle: title,
    dueDate,
  });
  alert(`Notified: ${sent} sent${failed ? `, ${failed} failed` : ""}.`);
}

function showEmailClassPrompt(built) {
  document.getElementById("email-class-prompt")?.remove();
  const box = document.createElement("div");
  box.id = "email-class-prompt";
  box.className = "email-class-prompt card";
  box.setAttribute("role", "status");
  box.innerHTML = built
    ? `<span>Assignment added. Email the class (${built.count})?</span>
       <a class="button" href="${built.url}" ${built.phone ? "" : `target="_blank" rel="noopener"`}>&#9993; Email class (Gmail)</a>
       <button type="button" class="secondary" data-close>Not now</button>`
    : `<span>Assignment added.</span><button type="button" class="secondary" data-close>OK</button>`;
  document.body.appendChild(box);
  const close = () => box.remove();
  box.querySelector("[data-close]").addEventListener("click", close);
  box.querySelector("a")?.addEventListener("click", () => setTimeout(close, 300));
  setTimeout(close, 30000);
}

// ---------- submissions ----------
function renderAssignmentContext(a) {
  const container = el("assignment-context");
  // Same as the student side: a Drive/Docs link pasted into the instructions
  // TEXT (not the file field) is shown inline too.
  const instructionsLink = a.instructionsLink || extractFirstEmbeddableUrl(a.instructions);
  const nothingToShow = !a.instructions && !a.instructionsLink && !a.rubricReferenceLink;
  container.innerHTML = `
    <details class="card">
      <summary><strong>Instructions &amp; rubric (reference)</strong></summary>
      <div style="margin-top:0.75rem;">
        ${nothingToShow ? '<p class="muted">No instructions or rubric reference set for this assignment.</p>' : ""}
        ${a.instructions ? `<p class="instructions-text">${escAttr(a.instructions)}</p>` : ""}
        ${embedBlockFor(instructionsLink, { label: "Instructions file" })}
        ${isHttpUrl(a.uploadFolderLink) ? `<div class="muted"><a href="${escAttr(a.uploadFolderLink)}" target="_blank" rel="noopener">Upload folder</a>${openInChromeButton(a.uploadFolderLink)}</div>` : ""}
        ${a.rubricReferenceLink ? `
          <label style="margin-top:0.75rem;">Rubric reference</label>
          ${embedBlockFor(a.rubricReferenceLink, { label: escAttr(a.rubricReferenceLink) })}` : ""}
      </div>
    </details>`;
}

async function openAssignment(assignmentId) {
  navSeq++;
  // Taken now, so it can't carry over to whatever is opened next.
  const highlight = highlightStudentName;
  highlightStudentName = "";
  state.assignmentId = assignmentId;
  const data = (await getDoc(doc(db, "assignments", assignmentId))).data();
  // The teacher left, or opened another one, while this was loading.
  if (state.assignmentId !== assignmentId) return superseded();
  const isMaterial = data.type === "material";
  el("assignment-view-title").textContent = data.title;
  el("edit-assignment-title").value = data.title || "";
  el("edit-assignment-lesson").innerHTML = topicOptionsHtml(data.lesson || "");
  editPlanDayWas = data.planDay || "";
  fillPlanDaySelect("edit-assignment", editPlanDayWas);
  el("edit-assignment-instructions").value = data.instructions || "";
  el("edit-assignment-instructions-link").value = data.instructionsLink || "";
  el("edit-assignment-allow-download").checked = data.allowDownload !== false; // missing = allowed
  el("edit-assignment-protect-file").checked = !!data.protectFile; // missing = not protected
  el("edit-assignment-upload-link").value = data.uploadFolderLink || "";
  el("edit-assignment-component").value = data.component || "written";
  el("edit-assignment-due").value = data.dueDate || "";
  el("edit-assignment-filetype").value = data.allowedFileTypes || "document";
  el("edit-assignment-codelang").value = langOf(data);
  el("edit-assignment-starter").value = data.starterCode || "";
  el("edit-assignment-total-points").value = data.totalPoints ?? "";
  el("edit-assignment-rubric-link").value = data.rubricReferenceLink || "";
  // A material's edit form hides the graded-only fields, and points must not
  // stay `required` (a hidden required field blocks submit).
  const editForm = el("edit-assignment-form");
  editForm.dataset.type = isMaterial ? "material" : "assignment";
  // Save writes to the assignment whose details fill the form, which is not
  // state.assignmentId while the next one is still loading.
  editForm.dataset.assignmentId = assignmentId;
  editForm.dataset.sectionId = data.sectionId || "";
  editForm.querySelectorAll(".assignment-only").forEach((n) => n.classList.toggle("hidden", isMaterial));
  el("edit-assignment-total-points").required = !isMaterial;
  resetQuizBuilder("edit-assignment-quiz-builder");
  if (!isMaterial && data.allowedFileTypes === "quiz") {
    const [keySnap, started, questions] = await Promise.all([
      getDoc(doc(db, "quizKeys", assignmentId)).catch(() => null),
      // Anyone started? (1 read) Unknown = treat as started, the safe side.
      getCountFromServer(ownerScopedQuery("quizAttempts", where("assignmentId", "==", assignmentId)))
        .then((snap) => snap.data().count > 0).catch(() => true),
      quizQuestions(assignmentId, data).catch((err) => { console.error(err); return null; }),
    ]);
    if (state.assignmentId !== assignmentId) return superseded();
    const answers = keySnap?.exists() ? keySnap.data().answers : {};
    // No builder when the questions can't be read, so Save can't overwrite them.
    if (!questions) alert("Couldn't load this quiz's questions. Press Refresh before editing it.");
    else mountQuizBuilder("edit-assignment-quiz-builder", {
      locked: started,
      items: joinQuiz(questions, answers),
      secondsPerItem: data.quiz?.secondsPerItem || 60,
      topic: data.title || "",
      drawCount: data.quiz?.drawCount || 0,
      requireApp: !!data.quiz?.requireApp,
    });
  }
  syncQuizBuilderVisibility("edit-");
  // A quiz stays a quiz (its type can't be switched to a link assignment and
  // back); link-only fields don't apply to it.
  const editIsQuiz = !isMaterial && data.allowedFileTypes === "quiz";
  el("edit-assignment-filetype-wrap").classList.toggle("hidden", editIsQuiz);
  editForm.querySelectorAll(".not-quiz").forEach((n) => n.classList.toggle("hidden", editIsQuiz));
  renderAssignmentContext(data);
  show("view-assignment");
  if (isMaterial) {
    // A material has no submissions - show the read-only content only and
    // hide the whole grading UI.
    el("scores-summary").innerHTML = "";
    el("images-gallery").innerHTML = "";
    el("submission-filter").classList.add("hidden");
    el("submission-filter-label").classList.add("hidden");
    drawnSubsId = null;
    el("submissions-list").innerHTML = '<p class="muted">This is a material — students read it, there is nothing to grade.</p>';
  } else {
    el("submission-filter").classList.remove("hidden");
    el("submission-filter-label").classList.remove("hidden");
    // Another assignment's cards, totals and photos (and their buttons) must
    // not sit under this title while its own submissions load.
    if (drawnSubsId !== assignmentId) {
      drawnSubsId = null;
      el("scores-summary").innerHTML = "";
      el("images-gallery").innerHTML = "";
      el("submissions-list").innerHTML = '<p class="muted">Loading submissions…</p>';
    }
    return { done: loadSubmissions({ highlight }) };
  }
}

el("edit-assignment-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const { assignmentId, sectionId } = e.target.dataset;
  const isMaterial = e.target.dataset.type === "material";
  const base = {
    title: el("edit-assignment-title").value.trim(),
    lesson: el("edit-assignment-lesson").value.trim(),
    instructions: el("edit-assignment-instructions").value.trim(),
    instructionsLink: el("edit-assignment-instructions-link").value.trim(),
    allowDownload: el("edit-assignment-allow-download").checked,
    protectFile: el("edit-assignment-protect-file").checked,
  };
  const payload = isMaterial ? base : {
    ...base,
    uploadFolderLink: el("edit-assignment-upload-link").value.trim(),
    component: el("edit-assignment-component").value,
    dueDate: el("edit-assignment-due").value,
    allowedFileTypes: el("edit-assignment-filetype").value,
    totalPoints: Number(el("edit-assignment-total-points").value) || 0,
    rubricReferenceLink: el("edit-assignment-rubric-link").value.trim(),
  };
  if (!isMaterial) Object.assign(payload, codeFields("edit-", payload.allowedFileTypes));
  let quizData = null;
  if (!isMaterial && payload.allowedFileTypes === "quiz") {
    quizData = readQuizBuilder("edit-assignment-quiz-builder");
    if (!quizData) return;
    payload.quiz = quizData.quiz;
    payload.totalPoints = quizData.totalPoints;
  }
  const planDay = el("edit-assignment-plan-day").value;
  const planDayChanged = !!state.plan && planDay !== editPlanDayWas;
  if (planDayChanged) payload.planDay = planDay || deleteField();
  const submitBtn = e.target.querySelector('button[type="submit"]');
  const done = await runGuarded(submitBtn, "Couldn't save the changes. Please try again.", async () => {
    const ref = doc(db, "assignments", assignmentId);
    if (quizData) {
      const batch = writeBatch(db);
      batch.set(doc(db, "quizKeys", assignmentId), { assignmentId, ownerEmail: state.viewAsEmail, answers: quizData.answers, v: 2 });
      batch.set(doc(db, "quizItems", assignmentId), { ownerEmail: state.viewAsEmail, questions: quizData.questions });
      batch.update(ref, payload);
      await batch.commit();
    } else {
      await updateDoc(ref, payload);
    }
    await touchSection(sectionId, { changed: [assignmentId] });
  });
  if (!done) return;
  toast("Saved.");
  if (state.assignmentId === assignmentId) await openAssignment(assignmentId);
  // Back shows the class list as it was drawn, so it is loaded again here. That
  // also gives the planner the new title, lesson and dates.
  if (state.sectionId === sectionId) loadAssignments().catch(console.error);
});

function renderScoresSummary(submissions, totalPoints) {
  const container = el("scores-summary");
  const graded = submissions
    .filter((s) => s.status === "published")
    .sort((a, b) => a.studentName.localeCompare(b.studentName));
  if (graded.length === 0) {
    container.innerHTML = "";
    return;
  }
  container.innerHTML = `
    <details class="card">
      <summary><strong>Scores summary (${graded.length} graded)</strong></summary>
      <table class="records-grid" style="margin-top:0.75rem;">
        <thead><tr><th>Name</th><th>Score</th></tr></thead>
        <tbody>${graded.map((s) => `<tr><td>${escAttr(displayStudentName(s.studentName))}</td><td>${escAttr(s.finalGrade?.score ?? "—")}/${escAttr(totalPoints ?? "—")}${s.returnCount > 0 ? ` <span class="muted">(max ${maxAfterReturns(totalPoints, s.returnCount)})</span>` : ""}</td></tr>`).join("")}</tbody>
      </table>
    </details>`;
}

// Shared by the per-assignment gallery below and the header-wide "Photo
// ZIPs" panel (getPhotoAssignments()/renderPhotosDropdown()) - all
// client-side (JSZip CDN), no Storage involved, since the images already
// live inline on the submission docs.
// onDownloaded (optional) runs after a successful download; "Free up space"
// uses it to learn which submissions' photos were safely saved (zippedSigs).
async function downloadPhotosZip(withPhotos, filename, buttonEl, onDownloaded) {
  buttonEl.disabled = true;
  const original = buttonEl.textContent;
  buttonEl.textContent = "Zipping...";
  try {
    await loadScriptOnce(JSZIP_CDN_URL);
    const zip = new JSZip();
    withPhotos.forEach((s) => {
      const safeName = s.name.replace(/[/\\:*?"<>|]/g, "-");
      s.photos.forEach((p, i) => {
        const base64 = p.split(",")[1];
        const ext = p.startsWith("data:image/webp") ? "webp" : p.startsWith("data:image/png") ? "png" : "jpg";
        zip.file(`${safeName}-page${i + 1}.${ext}`, base64, { base64: true });
      });
    });
    const blob = await zip.generateAsync({ type: "blob" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
    // Remember what was zipped (submission id -> photo fingerprint) so
    // "Free up space" only ever removes photos that are in a ZIP saved this session.
    withPhotos.forEach((s) => { if (s.id) zippedSigs.set(s.id, s.sig); });
    if (onDownloaded) onDownloaded();
  } catch (err) {
    alert("Couldn't build the ZIP: " + err.message);
  }
  buttonEl.disabled = false;
  buttonEl.textContent = original;
}

// submission id -> photoSig() at the moment its ZIP was downloaded (this
// session only; never persisted, so a reload requires a fresh ZIP first).
const zippedSigs = new Map();

// "Free up space": removes the photos of GRADED (published) submissions of one
// assignment once their ZIP is saved, to stay inside the 1 GiB Spark quota.
// Hard limits: published only (never pending/returned), only submissions whose
// photos are in a ZIP downloaded this session AND unchanged since (live re-read
// right before each write), only after the teacher types the assignment name.
// Scores, feedback and links stay. Attempt snapshots (they duplicate every
// photo) of those submissions are deleted too. Returns the freed ids.
async function freeUpPhotoSpace({ title, subs, sectionId, buttonEl }) {
  const candidates = photosFreeable(subs).filter((t) => zippedSigs.has(t.id));
  if (!candidates.length) {
    alert("Nothing to free: only graded (published) submissions whose photos are in a ZIP downloaded in this session can be removed. Download the ZIP first.");
    return [];
  }
  const pages = candidates.reduce((n, t) => n + t.pages, 0);
  const mb = (candidates.reduce((n, t) => n + t.bytes, 0) / 1048576).toFixed(1);
  const ok = confirmByTyping(
    `Remove the photos of ${candidates.length} graded submission${candidates.length > 1 ? "s" : ""} (${pages} page${pages > 1 ? "s" : ""}, about ${mb} MB) for "${title}"?

Only work you already published is touched; pending and returned work is never changed. Scores, feedback and links stay. The photos stay only in the ZIP you downloaded - this cannot be undone.`,
    title
  );
  if (!ok) return [];
  const original = buttonEl ? buttonEl.textContent : "";
  if (buttonEl) { buttonEl.disabled = true; buttonEl.textContent = "Freeing..."; }
  const freed = [];
  let freedBytes = 0;
  let skipped = 0;
  try {
    for (const t of candidates) {
      const ref = doc(db, "submissions", t.id);
      const fresh = await getDoc(ref);
      const f = fresh.exists() ? fresh.data() : null;
      // Re-check the LIVE doc: still published and photos unchanged since the ZIP.
      if (!f || f.status !== "published" || photoSig(f) !== zippedSigs.get(t.id)) { skipped++; continue; }
      await updateDoc(ref, {
        photoPages: [],
        photoData: deleteField(),
        photosRemovedAt: Date.now(),
        photosRemovedCount: t.pages,
      });
      await deleteWhere("submissionAttempts", "submissionId", t.id).catch((err) => console.warn("attempt cleanup failed:", err));
      await touchStudentSubs(f.studentUID, sectionId);
      zippedSigs.delete(t.id);
      freed.push(t.id);
      freedBytes += t.bytes;
    }
  } catch (err) {
    alert("Stopped early: " + friendlyError(err));
  }
  invalidateInbox();
  if (buttonEl) { buttonEl.disabled = false; buttonEl.textContent = original; }
  toast(`Freed ${(freedBytes / 1048576).toFixed(1)} MB from ${freed.length} submission${freed.length === 1 ? "" : "s"}${skipped ? ` (${skipped} skipped: changed since the ZIP)` : ""}.`, 6000);
  return freed;
}

const MAX_COLLAGE_PHOTOS = 14;
const COLLAGE_WIDTH = 1600;
const COLLAGE_HEIGHT = 1200;

// Decodes a base64 photo data-URI into an <img> so its natural size is known
// for the collage layout/docx embed - photos already live inline on the
// submission docs, no fetch/CORS step needed.
function loadImageFromDataUri(dataUri) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = dataUri;
  });
}

function canvasToBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

async function downloadCollagePng(canvas, filename) {
  const blob = await canvasToBlob(canvas);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

// Draws a scrapbook-style collage: photos at randomized sizes/rotation,
// scattered (not grid-aligned, deliberately allowed to overlap - that's what
// makes it read as a scrapbook instead of a plain grid), with a centered
// title/section/date badge drawn on top. No seeded RNG and nothing cached
// here - every call (including "Regenerate layout") recomputes fresh
// Math.random() placement, so the arrangement is genuinely different each time.
function drawScatteredCollage(ctx, canvas, { images, title, sectionName, dateLabel }) {
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = "#f7fafc";
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "#e2e8f0";
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, W - 4, H - 4);

  if (images.length === 0) return;

  const pool = images.length > MAX_COLLAGE_PHOTOS
    ? [...images].sort(() => Math.random() - 0.5).slice(0, MAX_COLLAGE_PHOTOS)
    : images;

  const cols = 4, rows = 4;
  const cellW = W / cols, cellH = H / rows;
  const cells = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) cells.push({ cx: c * cellW + cellW / 2, cy: r * cellH + cellH / 2 });
  cells.sort(() => Math.random() - 0.5);

  const placed = pool.slice(0, cells.length).map((p, i) => {
    const cell = cells[i];
    const targetW = cellW * (0.55 + Math.random() * 0.4);
    const targetH = targetW * (p.naturalHeight / p.naturalWidth);
    const jitterX = (Math.random() * 2 - 1) * cellW * 0.25;
    const jitterY = (Math.random() * 2 - 1) * cellH * 0.25;
    const angle = (Math.random() * 24 - 12) * Math.PI / 180;
    return { img: p, targetW, targetH, cx: cell.cx + jitterX, cy: cell.cy + jitterY, angle };
  });

  // Largest photos first so smaller ones layer on top - reads as layered snapshots.
  placed.sort((a, b) => (b.targetW * b.targetH) - (a.targetW * a.targetH));

  placed.forEach(({ img, targetW, targetH, cx, cy, angle }) => {
    // Clamp so the rotated bounding box never clips off the canvas edge.
    const diag = Math.sqrt(targetW * targetW + targetH * targetH);
    const clampedCx = Math.min(Math.max(cx, diag / 2), W - diag / 2);
    const clampedCy = Math.min(Math.max(cy, diag / 2), H - diag / 2);
    const mat = 12;
    ctx.save();
    ctx.translate(clampedCx, clampedCy);
    ctx.rotate(angle);
    ctx.shadowColor = "rgba(17,28,44,0.25)";
    ctx.shadowBlur = 14;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(-targetW / 2 - mat, -targetH / 2 - mat, targetW + mat * 2, targetH + mat * 2);
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.drawImage(img, -targetW / 2, -targetH / 2, targetW, targetH);
    ctx.restore();
  });

  // Centered circular badge, drawn last so it always reads clearly on top.
  // Text is sized first exactly as before (fit against a fixed baseline
  // radius, shrinking if too long); the badge is then shrunk to the
  // smallest radius that still fits that already-sized text, so a short
  // title/section/date no longer sits inside a badge padded out to the old
  // fixed size - long text still gets the full-size badge it always did.
  const CHORD_FACTOR = 0.85;
  const chordAt = (r, dy) => 2 * Math.sqrt(Math.max(r * r - dy * dy, 0)) * CHORD_FACTOR;
  const fitText = (text, maxWidth, startSize, weight) => {
    let size = startSize;
    ctx.font = `${weight} ${size}px 'Source Serif 4', Georgia, serif`;
    while (ctx.measureText(text).width > maxWidth && size > 10) {
      size -= 1;
      ctx.font = `${weight} ${size}px 'Source Serif 4', Georgia, serif`;
    }
    return size;
  };

  const scale = Math.min(W, H);
  const maxRadius = scale * 0.20; // baseline used to size text, same as the old fixed radius
  const minRadius = scale * 0.09; // floor so the badge never collapses for near-empty text

  const titleSize = fitText(title || "", chordAt(maxRadius, -maxRadius * 0.35), Math.round(maxRadius * 0.22), "bold");
  ctx.font = `bold ${titleSize}px 'Source Serif 4', Georgia, serif`;
  const titleW = ctx.measureText(title || "").width;

  const sectionSize = fitText(sectionName || "", chordAt(maxRadius, 0), Math.round(maxRadius * 0.14), "normal");
  ctx.font = `${sectionSize}px 'Source Serif 4', Georgia, serif`;
  const sectionW = ctx.measureText(sectionName || "").width;

  const dateSize = fitText(dateLabel || "", chordAt(maxRadius, maxRadius * 0.35), Math.round(maxRadius * 0.11), "normal");
  ctx.font = `${dateSize}px 'Source Serif 4', Georgia, serif`;
  const dateW = ctx.measureText(dateLabel || "").width;

  // Solves the chord-width formula (width <= 2*sqrt(r^2 - dy^2)*factor, with
  // dy expressed as a fraction of r) for the smallest radius that fits `w`.
  const radiusForWidth = (w, dyFrac) =>
    w <= 0 ? 0 : w / (2 * CHORD_FACTOR * Math.sqrt(Math.max(1 - dyFrac * dyFrac, 0.01)));
  const stackedHeight = (titleSize + sectionSize + dateSize) * 1.1;
  const radius = Math.min(Math.max(Math.max(
    radiusForWidth(titleW, 0.35),
    radiusForWidth(sectionW, 0),
    radiusForWidth(dateW, 0.35),
    stackedHeight / 1.3
  ), minRadius), maxRadius);

  const bcx = W / 2, bcy = H / 2;
  ctx.save();
  ctx.beginPath();
  ctx.arc(bcx, bcy, radius + 10, 0, Math.PI * 2);
  ctx.setLineDash([6, 6]);
  ctx.strokeStyle = "#002045";
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.beginPath();
  ctx.arc(bcx, bcy, radius, 0, Math.PI * 2);
  ctx.fillStyle = "#fffaf0";
  ctx.fill();
  ctx.lineWidth = 5;
  ctx.strokeStyle = "#002045";
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  ctx.fillStyle = "#002045";
  ctx.font = `bold ${titleSize}px 'Source Serif 4', Georgia, serif`;
  ctx.fillText(title || "", bcx, bcy - radius * 0.28);

  ctx.font = `${sectionSize}px 'Source Serif 4', Georgia, serif`;
  ctx.fillText(sectionName || "", bcx, bcy + 2);

  ctx.fillStyle = "#4a5568";
  ctx.font = `${dateSize}px 'Source Serif 4', Georgia, serif`;
  ctx.fillText(dateLabel || "", bcx, bcy + radius * 0.32);
  ctx.restore();

  // Two simple decorative flourishes, drawn as plain shapes (not emoji -
  // inconsistent glyph rendering across OS/font stacks would show up in the
  // rasterized PNG/docx output).
  ctx.save();
  ctx.fillStyle = "rgba(148,163,184,0.55)";
  const cloudX = W * 0.1, cloudY = H * 0.12;
  [[0, 0, 30], [26, -10, 24], [50, 0, 28], [22, 12, 22]].forEach(([dx, dy, r]) => {
    ctx.beginPath();
    ctx.arc(cloudX + dx, cloudY + dy, r, 0, Math.PI * 2);
    ctx.fill();
  });
  ctx.restore();

  ctx.save();
  const potX = W * 0.9, potY = H * 0.88;
  ctx.fillStyle = "#c05621";
  ctx.beginPath();
  ctx.moveTo(potX - 22, potY);
  ctx.lineTo(potX + 22, potY);
  ctx.lineTo(potX + 14, potY + 36);
  ctx.lineTo(potX - 14, potY + 36);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "#38a169";
  [[-14, -18], [0, -26], [14, -18]].forEach(([dx, dy]) => {
    ctx.beginPath();
    ctx.ellipse(potX + dx, potY + dy, 10, 18, dx === 0 ? 0 : dx < 0 ? -Math.PI / 6 : Math.PI / 6, 0, Math.PI * 2);
    ctx.fill();
  });
  ctx.restore();
}

function collageDateLabel() {
  const from = el("report-date-from").value;
  const to = el("report-date-to").value;
  if (!from && !to) return "";
  if (from && to && from !== to) return `${from} to ${to}`;
  return from || to;
}

// Short auto-draft so the report reads as a brief explanation of the WFH
// activity, not a submission count - folds in the assignment's own
// `instructions` text (already shown to students) when present, since
// that's the closest existing data to an actual activity description.
// Teacher can freely rewrite this before generating.
function draftReportDescription({ assignmentTitle, sectionName, instructions, dateLabel }) {
  const dateClause = dateLabel ? ` on ${dateLabel}` : "";
  let sentence = `Students of ${sectionName || "the class"} completed "${assignmentTitle}" as a work-from-home activity${dateClause}, submitting photo documentation of their work.`;
  if (instructions && instructions.trim()) {
    sentence += ` ${instructions.trim()}`;
  }
  return sentence;
}

// Decodes every submitted photo once, draws the initial collage, then wires
// "Regenerate layout" (redraw with fresh randomization) and the two export
// buttons. Runs inside the same per-assignment gallery scope as the existing
// ZIP download, so no extra Firestore reads are needed.
async function renderCollagePreview(withPhotos, context) {
  const canvas = el("collage-preview");
  canvas.width = COLLAGE_WIDTH;
  canvas.height = COLLAGE_HEIGHT;
  const ctx = canvas.getContext("2d");

  const flatPhotos = [];
  withPhotos.forEach((s) => s.photos.forEach((p) => flatPhotos.push(p)));
  const images = await Promise.all(flatPhotos.map(loadImageFromDataUri));

  const draw = () => drawScatteredCollage(ctx, canvas, {
    images,
    title: el("report-title").value || context.assignmentTitle,
    sectionName: context.sectionName || "",
    dateLabel: collageDateLabel(),
  });
  draw();

  el("regenerate-collage").addEventListener("click", draw);
  el("report-title").addEventListener("input", draw);
  el("report-date-from").addEventListener("change", draw);
  el("report-date-to").addEventListener("change", draw);

  el("download-collage-png").addEventListener("click", async (e) => {
    const btn = e.target;
    btn.disabled = true;
    try {
      const title = el("report-title").value || context.assignmentTitle;
      await downloadCollagePng(canvas, `${title.replace(/[/\\:*?"<>|]/g, "-")}-collage.png`);
    } finally {
      btn.disabled = false;
    }
  });

  el("generate-report-docx").addEventListener("click", (e) =>
    generateOfficialAccomplishmentReport(context, canvas, e.target));
}

// ---------- official DepEd template report ----------
// Clones the real "Individual Daily Log and Accomplishment Report" template
// (assets/accomplishment-report-official.docx - a tokenized, single-activity
// copy of the actual government form the teacher submits) - patches its raw
// word/document.xml text and swaps one placeholder image's bytes, so every
// original font/seal/table border survives untouched. See
// .claude/Skills/deped-accomplishment-report for the separate, multi-date,
// agent-driven version of this same template - that one is for combining
// several activity dates into one submission; this one is the single-
// activity, in-app equivalent tied to one assignment's collage.
const OFFICIAL_REPORT_TEMPLATE_URL = "assets/accomplishment-report-official.docx";

function escapeXmlText(s) {
  return String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

function formatLongDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

function formatLongDateWithWeekday(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  const withWeekday = new Date(y, m - 1, d).toLocaleDateString("en-US", {
    weekday: "long", year: "numeric", month: "long", day: "numeric",
  });
  return withWeekday.replace(/^(\w+), (.*)$/, "$2 ($1)");
}

async function buildOfficialReportDocxBlob(tokens, collageArrayBuffer, collageWidth, collageHeight) {
  await loadScriptOnce(JSZIP_CDN_URL);
  const templateBuffer = await (await fetch(OFFICIAL_REPORT_TEMPLATE_URL)).arrayBuffer();
  const zip = await JSZip.loadAsync(templateBuffer);

  const EMU_PER_INCH = 914400;
  const imgCx = Math.round(5 * EMU_PER_INCH);
  const imgCy = Math.round(imgCx * (collageHeight / collageWidth));

  let xml = await zip.file("word/document.xml").async("string");
  for (const [key, value] of Object.entries({ ...tokens, IMG_CX: imgCx, IMG_CY: imgCy })) {
    xml = xml.split(`{{${key}}}`).join(escapeXmlText(value));
  }
  zip.file("word/document.xml", xml);
  zip.file("word/media/image4.png", collageArrayBuffer); // the template's one placeholder photo slot

  return zip.generateAsync({ type: "blob" });
}

async function generateOfficialAccomplishmentReport(context, canvas, buttonEl) {
  buttonEl.disabled = true;
  const original = buttonEl.textContent;
  buttonEl.textContent = "Generating...";
  try {
    const fromDate = el("report-date-from").value;
    const toDate = el("report-date-to").value;
    const dateCovered = fromDate && toDate && fromDate !== toDate
      ? `${formatLongDate(fromDate)} to ${formatLongDate(toDate)}`
      : formatLongDate(fromDate || toDate);
    const rowDate = formatLongDateWithWeekday(fromDate || toDate);

    const collageBlob = await canvasToBlob(canvas);
    const collageArrayBuffer = await collageBlob.arrayBuffer();
    const blob = await buildOfficialReportDocxBlob({
      EMPLOYEE_NAME: el("report-employee-name").value,
      DATE_COVERED: dateCovered,
      ARRANGEMENT: el("report-arrangement").value,
      ROW_DATE: rowDate,
      ROW_TIME: `Time: ${el("report-time").value}`,
      ROW_ACCOMPLISHMENTS: el("report-description").value,
      MOV_DATE: dateCovered,
      SUBMITTED_BY_NAME: el("report-submitted-name").value,
      SUBMITTED_BY_TITLE: el("report-submitted-title").value,
      VERIFIED_BY_NAME: el("report-verified-name").value,
      VERIFIED_BY_TITLE: el("report-verified-title").value,
      APPROVED_BY_NAME: el("report-approved-name").value,
      APPROVED_BY_TITLE: el("report-approved-title").value,
      SUBMITTED_DATE: formatLongDate(new Date().toISOString().slice(0, 10)),
    }, collageArrayBuffer, canvas.width, canvas.height);

    const title = el("report-title").value || context.assignmentTitle;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${title.replace(/[/\\:*?"<>|]/g, "-")}-DepEd-report.docx`;
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (err) {
    alert("Couldn't build the official report: " + err.message);
  }
  buttonEl.disabled = false;
  buttonEl.textContent = original;
}

// A per-assignment gallery of every submitted photo (photoPages, or the
// legacy single photoData), with a one-click "download everything as one
// ZIP" button. Easy to miss if this assignment has no other open card
// nearby (it's a collapsed <details>) - the header "Photo ZIPs" panel
// (getPhotoAssignments() below) surfaces the same download across every
// assignment at once, so it doesn't require drilling in here first.
function renderImagesGallery(submissions, assignmentTitle, context) {
  const container = el("images-gallery");
  const withPhotos = submissions
    .map((s) => ({ id: s.id, sig: photoSig(s), name: displayStudentName(s.studentName), photos: (s.photoPages?.length ? s.photoPages : s.photoData ? [s.photoData] : []).filter(isImageDataUrl) }))
    .filter((s) => s.photos.length > 0);
  if (withPhotos.length === 0) {
    container.innerHTML = "";
    return;
  }
  const total = withPhotos.reduce((sum, s) => sum + s.photos.length, 0);
  const defaultDescription = draftReportDescription({
    assignmentTitle, sectionName: context?.sectionName, instructions: context?.instructions, dateLabel: "",
  });
  container.innerHTML = `
    <details class="card">
      <summary><strong>Photo submissions</strong> (${total} image${total > 1 ? "s" : ""} from ${withPhotos.length} student${withPhotos.length > 1 ? "s" : ""})</summary>
      <div style="margin-top:0.75rem;">
        <button type="button" id="download-all-photos">Download all as ZIP</button>
        ${context?.assignmentId ? '<button type="button" class="secondary" id="free-up-space" disabled title="Download the ZIP first, then remove the photos of graded work to free database space">Free up space</button>' : ""}
        <div class="photo-thumbs" style="margin-top:0.75rem;">
          ${withPhotos.map((s) => s.photos.map((p, i) =>
            `<button type="button" class="photo-thumb-btn" data-photo-src="${escAttr(p)}" title="${escAttr(s.name)} - page ${i + 1}"><img src="${escAttr(p)}" /></button>`
          ).join("")).join("")}
        </div>
      </div>
      <div class="card" style="margin-top:1rem;">
        <strong>Accomplishment report</strong>
        <p class="muted" style="margin-top:0.25rem;">For DepEd modular/work-from-home activity documentation.</p>
        <label>Report title</label>
        <input id="report-title" value="${escAttr(assignmentTitle)}" />
        <label>Date(s) covered</label>
        <div style="display:flex; gap:0.5rem;">
          <input type="date" id="report-date-from" />
          <input type="date" id="report-date-to" />
        </div>
        <label>Activity description</label>
        <textarea id="report-description" rows="3">${escAttr(defaultDescription)}</textarea>
        <div style="margin-top:0.75rem;">
          <canvas id="collage-preview" class="collage-preview"></canvas>
        </div>
        <div style="margin-top:0.5rem;">
          <button type="button" class="secondary" id="regenerate-collage">Regenerate layout</button>
          <button type="button" class="secondary" id="download-collage-png">Download Collage (PNG)</button>
          <button type="button" id="generate-report-docx">Generate Accomplishment Report (.docx)</button>
        </div>
        <details style="margin-top:0.75rem;">
          <summary class="muted" style="cursor:pointer;">Report settings</summary>
          <div style="margin-top:0.5rem;">
            <label>Employee name</label>
            <input id="report-employee-name" value="IAN JOSEPH F. GALUTIRA" />
            <label>Arrangement</label>
            <input id="report-arrangement" value="Work-from-Home" />
            <label>Time</label>
            <input id="report-time" value="7:30 AM - 4:30 PM" />
            <label>Submitted by (name / title)</label>
            <div style="display:flex; gap:0.5rem;">
              <input id="report-submitted-name" value="IAN JOSEPH F. GALUTIRA" />
              <input id="report-submitted-title" value="Teacher II" />
            </div>
            <label>Verified by (name / title)</label>
            <div style="display:flex; gap:0.5rem;">
              <input id="report-verified-name" value="MIGUEL V. CACHO, PhD" />
              <input id="report-verified-title" value="Head Teacher III/OIC, SHS" />
            </div>
            <label>Approved by (name / title)</label>
            <div style="display:flex; gap:0.5rem;">
              <input id="report-approved-name" value="HAZEL O. MARIANO, PhD" />
              <input id="report-approved-title" value="Principal IV" />
            </div>
          </div>
        </details>
      </div>
    </details>`;
  const freeBtn = el("free-up-space");
  const syncFreeBtn = () => {
    if (freeBtn) freeBtn.disabled = !photosFreeable(submissions).some((t) => zippedSigs.has(t.id));
  };
  syncFreeBtn();
  el("download-all-photos").addEventListener("click", (e) =>
    downloadPhotosZip(withPhotos, `${assignmentTitle.replace(/[/\\:*?"<>|]/g, "-")}-photos.zip`, e.target, syncFreeBtn));
  if (freeBtn) freeBtn.addEventListener("click", async () => {
    const freed = await freeUpPhotoSpace({ title: assignmentTitle, subs: submissions, sectionId: context.sectionId, buttonEl: freeBtn });
    if (freed.length) loadSubmissions(); // fresh fetch so cards show "Photos archived"
  });

  renderCollagePreview(withPhotos, { ...context, assignmentTitle });
}

// Header-wide list of every assignment (across every subject/section this
// teacher owns) that has at least one photo submission, each with its own
// ZIP button - so downloading photos doesn't require opening each
// assignment's own (collapsed-by-default) Photo submissions card first.
async function getPhotoAssignments() {
  const [subjectsSnap, sectionsSnap, assignSnap, subSnap] = await Promise.all([
    // Names only: reuse the structure cache (invalidateStructure() keeps it
    // fresh). Submissions stay a direct read - the photos themselves are needed.
    cachedOwnerDocs("subjects", "subjects"),
    cachedOwnerDocs("sections", "sections"),
    cachedOwnerDocs("assignments", "assignments"),
    getDocs(ownerScopedQuery("submissions")),
  ]);
  const subjectNames = new Map(subjectsSnap.docs.map((d) => [d.id, d.data().name]));
  const sections = new Map(sectionsSnap.docs.map((d) => [d.id, d.data()]));
  const assignments = new Map(assignSnap.docs.map((d) => [d.id, d.data()]));

  const byAssignment = new Map();
  subSnap.forEach((d) => {
    if (!ownedByViewAs(d.data())) return; // admin's unfiltered submissions query includes every teacher's - narrow to mine/legacy
    const s = d.data();
    const photos = s.photoPages?.length ? s.photoPages : s.photoData ? [s.photoData] : [];
    if (photos.length === 0) return;
    if (!byAssignment.has(s.assignmentId)) byAssignment.set(s.assignmentId, []);
    byAssignment.get(s.assignmentId).push({
      id: d.id, sig: photoSig(s), status: s.status, studentUID: s.studentUID, photoPages: s.photoPages, photoData: s.photoData,
      name: displayStudentName(s.studentName), photos,
    });
  });

  return [...byAssignment.entries()].map(([assignmentId, withPhotos]) => {
    const a = assignments.get(assignmentId) || {};
    const section = sections.get(a.sectionId) || {};
    const total = withPhotos.reduce((sum, s) => sum + s.photos.length, 0);
    return {
      assignmentId,
      sectionId: a.sectionId,
      title: a.title || "(deleted assignment)",
      sectionName: section.sectionName || "(deleted section)",
      subjectName: subjectNames.get(section.subjectId) || "(deleted subject)",
      withPhotos,
      total,
    };
  }).sort((x, y) => y.total - x.total);
}

function renderPhotosDropdown(list) {
  const dropdown = el("photos-dropdown");
  if (list.length === 0) {
    dropdown.innerHTML = '<p class="muted" style="padding:0.5rem 0.75rem;">No photo submissions yet.</p>';
    return;
  }
  dropdown.innerHTML = list.map((p, i) => `
    <div class="notif-item" style="display:flex; align-items:center; justify-content:space-between; gap:0.5rem;">
      <span>${escAttr(p.title)} <span class="muted">(${escAttr(p.subjectName)} &rsaquo; ${escAttr(p.sectionName)}) — ${p.total} photo${p.total > 1 ? "s" : ""}</span></span>
      <span style="flex-shrink:0; display:flex; gap:0.35rem;">
        <button type="button" class="secondary" data-zip-index="${i}">ZIP</button>
        <button type="button" class="secondary" data-free-index="${i}" disabled title="Download this ZIP first, then remove the photos of graded work to free database space">Free up space</button>
      </span>
    </div>`).join("");
  const syncFree = (i) => {
    const b = dropdown.querySelector(`[data-free-index="${i}"]`);
    if (b) b.disabled = !photosFreeable(list[i].withPhotos).some((t) => zippedSigs.has(t.id));
  };
  list.forEach((_, i) => syncFree(i));
  dropdown.querySelectorAll("[data-zip-index]").forEach((b) =>
    b.addEventListener("click", () => {
      const i = Number(b.dataset.zipIndex);
      const p = list[i];
      downloadPhotosZip(p.withPhotos, `${p.title.replace(/[/\\:*?"<>|]/g, "-")}-photos.zip`, b, () => syncFree(i));
    }));
  dropdown.querySelectorAll("[data-free-index]").forEach((b) =>
    b.addEventListener("click", async () => {
      const i = Number(b.dataset.freeIndex);
      const p = list[i];
      const freed = await freeUpPhotoSpace({ title: p.title, subs: p.withPhotos, sectionId: p.sectionId, buttonEl: b });
      if (!freed.length) return;
      // Update the list in memory (no whole-collection re-read) and redraw.
      p.withPhotos = p.withPhotos.filter((s) => !freed.includes(s.id));
      p.total = p.withPhotos.reduce((sum, s) => sum + s.photos.length, 0);
      renderPhotosDropdown(list.filter((x) => x.withPhotos.length > 0));
    }));
}

el("photos-bell").addEventListener("click", async (e) => {
  e.stopPropagation();
  const dropdown = el("photos-dropdown");
  if (!dropdown.classList.contains("hidden")) {
    dropdown.classList.add("hidden");
    return;
  }
  closeNotifDropdown();
  dropdown.innerHTML = '<p class="muted" style="padding:0.5rem 0.75rem;">Loading...</p>';
  dropdown.classList.remove("hidden");
  positionDropdown(el("photos-bell"), dropdown);
  try {
    renderPhotosDropdown(await getPhotoAssignments());
  } catch (err) {
    dropdown.innerHTML = '<p class="muted" style="padding:0.5rem 0.75rem;">Couldn\'t load photo submissions.</p>';
  }
});
document.addEventListener("click", (e) => {
  if (!e.target.closest("#photos-bell, #photos-dropdown")) el("photos-dropdown").classList.add("hidden");
});

// Set right before openAssignment() when arriving via the Home dashboard's
// global student search, so the matching row gets scrolled to/highlighted
// once - cleared right after use so a later, normal visit to the same
// assignment doesn't keep highlighting it.
let highlightStudentName = "";

// Spark read budget: the raw fetches of the open assignment are memoized so a
// Publish / Return / filter change re-renders from memory (with the
// just-written submission patched in) instead of re-reading every submission -
// that used to cost a whole class's docs per graded student. Any other caller
// (opening the assignment, delete, redo, retake, rename...) fetches fresh.
let subsMemo = null; // { assignmentId, docs, aDoc, quizRaw }
async function loadSubmissions(opts = {}) {
  const assignmentId = state.assignmentId;
  // A save or publish that finishes after the teacher left has nothing to draw.
  if (!assignmentId) return;
  const filter = el("submission-filter").value;
  const highlight = opts.highlight || "";
  let memo = subsMemo;
  if (!(opts.reuse && memo && memo.assignmentId === assignmentId)) {
    const q = ownerScopedQuery("submissions", where("assignmentId", "==", assignmentId));
    const [freshSnap, freshA] = await Promise.all([getDocs(q), getDoc(doc(db, "assignments", assignmentId))]);
    // Late answer: don't draw or remember it under the assignment now open.
    if (state.assignmentId !== assignmentId) return;
    memo = subsMemo = { assignmentId, docs: freshSnap.docs, aDoc: freshA, quizRaw: null };
  }
  if (opts.patch) memo.docs = memo.docs.map((d) => (d.id === opts.patch.id ? patchedDoc(d, opts.patch.data) : d));
  const snap = { docs: memo.docs };
  const aDoc = memo.aDoc;
  const ownedDocs = snap.docs.filter((d) => ownedByViewAs(d.data()));
  const a = aDoc.data() || {};
  const isQuiz = a.allowedFileTypes === "quiz";
  // Waited for before anything is drawn, so the screen is updated in one go.
  const quiz = isQuiz ? await loadQuizReviewData(assignmentId, a, ownedDocs, memo) : null;
  if (state.assignmentId !== assignmentId) return;
  drawnSubsId = assignmentId;
  renderScoresSummary(ownedDocs.map((d) => d.data()), aDoc.data()?.totalPoints);
  renderImagesGallery(ownedDocs.map((d) => ({ ...d.data(), id: d.id })), aDoc.data()?.title || "submissions", {
    assignmentId,
    sectionId: aDoc.data()?.sectionId,
    subjectName: state.subjectName,
    sectionName: el("section-view-name").textContent,
    instructions: aDoc.data()?.instructions,
  });
  const list = el("submissions-list");
  list.innerHTML = "";
  if (quiz) list.appendChild(quiz.unfinishedCard);
  // Pending (and AI-drafted, still unreviewed) submissions need the
  // teacher's attention most - surface those first instead of leaving them
  // buried among already-published ones in query order.
  const STATUS_PRIORITY = { pending: 0, "ai-drafted": 1, returned: 2, published: 3 };
  const sortedDocs = ownedDocs.slice().sort(
    (a, b) => (STATUS_PRIORITY[a.data().status] ?? 4) - (STATUS_PRIORITY[b.data().status] ?? 4)
  );
  // Older submissions have random ids, so one student could end up with two
  // docs for this assignment (a fresh one carries no returnCount). New ones
  // use assignmentId_uid ids (firestore.rules), so only legacy data can match.
  const perStudent = new Map();
  ownedDocs.forEach((d) => {
    const uid = d.data().studentUID;
    if (uid) perStudent.set(uid, (perStudent.get(uid) || 0) + 1);
  });
  sortedDocs.forEach((d) => {
    const s = d.data();
    if (filter !== "all" && s.status !== filter) return;
    const row = document.createElement("div");
    row.className = "card";
    if (highlight && matchesNameSearch(s.studentName, highlight)) row.dataset.searchHighlight = "true";
    const safeLink = isHttpUrl(s.link) ? String(s.link).trim() : "";
    const embedUrl = safeLink ? toEmbedUrl(safeLink) : null;
    const safePages = (s.photoPages || []).filter(isImageDataUrl);
    const linkBlock = safePages.length > 0
      ? `<div class="photo-thumbs">${safePages.map((p, i) => `<button type="button" class="photo-thumb-btn" data-photo-src="${escAttr(p)}" title="page ${i + 1}"><img src="${escAttr(p)}" /></button>`).join("")}</div>`
      : isImageDataUrl(s.photoData) // legacy single-photo submissions made before multi-page support
        ? `<button type="button" class="photo-thumb-btn" data-photo-src="${escAttr(s.photoData)}" title="submitted photo"><img src="${escAttr(s.photoData)}" class="photo-preview" /></button>`
        : embedUrl
        ? `<iframe src="${escAttr(embedUrl)}" class="submission-preview"></iframe>
         <div class="muted"><a href="${escAttr(safeLink)}" target="_blank" rel="noopener">open in new tab</a></div>`
        : safeLink
        ? `<div class="muted"><a href="${escAttr(safeLink)}" target="_blank" rel="noopener">${escAttr(safeLink)}</a></div>`
        : (s.link ? `<div class="muted">${escAttr(s.link)}</div>` : "");
    const archivedNote = s.photosRemovedAt
      ? `<div class="muted">Photos archived by teacher (${Number(s.photosRemovedCount) || 0} page${Number(s.photosRemovedCount) === 1 ? "" : "s"}) - saved in your ZIP download.</div>`
      : "";
    // Pasted-code submissions (Code assignments): show the source highlighted,
    // the student's saved run output, and a Run button so the teacher can
    // re-run it here without leaving the review screen.
    const lang = langOf(a);
    const info = CODE_LANGS[lang];
    const codeBlock = s.code
      ? codeBlockHtml(s.code, info.hl)
        + (s.codeOutput ? `<div class="muted">Student's saved output</div><pre class="code-output">${escAttr(s.codeOutput)}</pre>` : "")
        + `<div class="code-run">${info.mode === "run" ? `<textarea class="code-stdin" rows="2" spellcheck="false" placeholder="Program input (optional, one answer per line)" data-teacher-stdin="${escAttr(d.id)}"></textarea>` : ""}<button type="button" class="secondary" data-run-code="${escAttr(d.id)}" data-lang="${lang}">${info.mode === "preview" ? "&#128065; Preview" : "&#9654; Run this"}</button></div>`
        + `<pre class="code-output hidden" data-teacher-output="${escAttr(d.id)}"></pre><div class="hidden" data-teacher-preview="${escAttr(d.id)}"></div>`
      : "";
    const demoBlock = isHttpUrl(s.demoLink)
      ? `<div class="muted">Demo video</div>${embedBlockFor(String(s.demoLink).trim(), { label: "Open demo video" })}`
      : "";
    const quizBlock = quiz ? quizResultHtml(d.id, s, quiz.assignment, quiz) : "";
    row.innerHTML = `
      <strong id="sub-name-${escAttr(d.id)}">${escAttr(displayStudentName(s.studentName))}</strong>
      <button type="button" class="secondary" data-edit-sub-name="${escAttr(d.id)}" data-uid="${escAttr(s.studentUID || "")}" data-raw="${escAttr(s.studentName || "")}" style="margin-left:0.4rem;">Edit name</button>
      <span class="status-${escAttr(s.status)}"> — ${escAttr(s.status)}</span>
      ${s.resubmitRequested ? ' <span class="status-pending">redo requested</span>' : ""}
      ${perStudent.get(s.studentUID) > 1 ? ' <span class="status-returned" title="This student has more than one submission for this assignment. Check the older one for a late-resubmission penalty (returned count) before grading.">⚠ duplicate submission</span>' : ""}
      ${quizBlock}
      ${quiz ? "" : codeBlock}
      ${quiz ? "" : linkBlock}
      ${quiz ? "" : demoBlock}
      ${archivedNote}
      <div id="detail-${escAttr(d.id)}"></div>
      <div style="margin-top:0.5rem;">
        ${AI_CHECK_ENABLED ? `<button data-ai="${escAttr(d.id)}">Run AI Check</button>` : ""}
        ${s.resubmitRequested ? `<button data-allow-redo="${escAttr(d.id)}">Allow redo</button>` : ""}
        <button class="secondary" data-review="${escAttr(d.id)}">Review / Grade</button>
        ${quiz ? `<button class="secondary" data-quiz-retake="${escAttr(d.id)}">Allow retake</button>` : ""}
        <button class="danger" data-delete-sub="${escAttr(d.id)}">Delete</button>
      </div>`;
    list.appendChild(row);
  });
  highlightWithin(list);
  const highlighted = list.querySelector('[data-search-highlight="true"]');
  if (highlighted) highlighted.scrollIntoView({ behavior: "smooth", block: "center" });
  // Teacher-side Run of a pasted-code submission (reuses the Wandbox runner).
  list.querySelectorAll("[data-run-code]").forEach((b) =>
    b.addEventListener("click", async () => {
      const rowEl = b.closest(".card");
      const codeEl = rowEl && rowEl.querySelector(".code-block code");
      const outPane = rowEl && rowEl.querySelector(`[data-teacher-output="${CSS.escape(b.dataset.runCode)}"]`);
      if (!codeEl || !outPane) return;
      const runLang = b.dataset.lang || "java";
      if (CODE_LANGS[runLang].mode === "preview") {
        mountPreview(rowEl.querySelector(`[data-teacher-preview="${CSS.escape(b.dataset.runCode)}"]`), codeEl.textContent);
        return;
      }
      const original = b.textContent;
      b.disabled = true;
      b.textContent = "Running...";
      outPane.classList.remove("hidden");
      outPane.textContent = "Running...";
      try {
        const stdin = rowEl.querySelector(`[data-teacher-stdin="${CSS.escape(b.dataset.runCode)}"]`)?.value || "";
        const { output } = await runCode(runLang, codeEl.textContent, stdin ? stdin.replace(/\s*$/, "\n") : "");
        outPane.textContent = output;
      } catch (err) {
        outPane.textContent = "Couldn't run: " + err.message;
      } finally {
        b.disabled = false;
        b.textContent = original;
      }
    }));
  if (AI_CHECK_ENABLED) {
    list.querySelectorAll("[data-ai]").forEach((b) =>
      b.addEventListener("click", () => runAiCheck(b.dataset.ai)));
  }
  list.querySelectorAll("[data-review]").forEach((b) =>
    b.addEventListener("click", () => openReview(b.dataset.review)));
  if (quiz) wireQuizReview(list, ownedDocs, quiz);
  // Grant a student's redo request: reopen the graded submission for editing
  // (status -> "returned", the same reopened state as "Return for revision")
  // and clear the request flag. The old finalGrade is deliberately kept - it
  // stays the student's current grade until the redone work is re-graded.
  list.querySelectorAll("[data-allow-redo]").forEach((b) =>
    b.addEventListener("click", async () => {
      const ok = confirm("Reopen this graded assignment so the student can redo it? Their current grade stays until you re-grade the new work.");
      if (!ok) return;
      const done = await runGuarded(b, "Couldn't reopen the submission. Please try again.", async () => {
        await updateDoc(doc(db, "submissions", b.dataset.allowRedo), {
          status: "returned",
          resubmitRequested: false,
          returnedAt: Date.now(),
        });
        await touchStudentSubs(ownedDocs.find((d) => d.id === b.dataset.allowRedo)?.data().studentUID, a.sectionId);
      });
      if (!done) return;
      alert("Reopened — the student can now edit and resubmit.");
      loadSubmissions();
      refreshNotifications();
    }));
  list.querySelectorAll("[data-delete-sub]").forEach((b) =>
    b.addEventListener("click", async () => {
      const s = ownedDocs.find((d) => d.id === b.dataset.deleteSub)?.data();
      const ok = confirmByTyping(
        `Delete ${s?.studentName || "this student"}'s submission? This cannot be undone.`,
        s?.studentName || ""
      );
      if (!ok) return;
      const done = await runGuarded(b, "Couldn't delete the submission. Please try again.", async () => {
        await deleteDoc(doc(db, "submissions", b.dataset.deleteSub));
        await touchStudentSubs(s?.studentUID, a.sectionId);
        // Also drop any archived returned-version snapshots for this submission.
        await deleteWhere("submissionAttempts", "submissionId", b.dataset.deleteSub).catch(() => {});
      });
      if (!done) return;
      toast("Deleted.");
      loadSubmissions();
    }));

  // Fix a garbled name right while reviewing the work, instead of having to
  // go find the student in Enrolled Students first.
  list.querySelectorAll("[data-edit-sub-name]").forEach((b) =>
    b.addEventListener("click", () => {
      const submissionId = b.dataset.editSubName;
      const nameEl = el(`sub-name-${submissionId}`);
      const current = b.dataset.raw;
      nameEl.innerHTML = `<input id="edit-sub-name-input-${escAttr(submissionId)}" value="${escAttr(current)}" style="width:auto; display:inline-block; margin-bottom:0;" />`;
      const input = el(`edit-sub-name-input-${submissionId}`);
      input.focus();
      input.select();
      let saved = false;
      const save = async () => {
        if (saved) return;
        saved = true;
        const name = input.value.trim();
        if (name && name !== current) {
          await renameStudentEverywhere(b.dataset.uid, name);
        }
        loadSubmissions();
      };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
      input.addEventListener("blur", save);
    }));
}
el("submission-filter").addEventListener("change", () => loadSubmissions({ reuse: true }));

// ---------- Quiz review (auto-score + cheating signals) ----------
// Latest auto-score per submission id (incl. teacher "Accept" overrides), so
// openReview() can pre-fill the score box.
const quizAutoScores = new Map();

// One read each for the answer key and the start records, shared by every
// row. Both best-effort: no key -> no auto-score (teacher grades by hand).
async function loadQuizReviewData(assignmentId, a, ownedDocs, memo = null) {
  // Reuses loadSubmissions()'s memo (Publish/Return re-render) when present.
  const raw = memo?.quizRaw || await Promise.all([
    getDoc(doc(db, "quizKeys", assignmentId)).catch(() => null),
    getDocs(ownerScopedQuery("quizAttempts", where("assignmentId", "==", assignmentId))).catch(() => null),
    quizQuestions(assignmentId, a).catch((err) => { console.error(err); return null; }),
  ]);
  const [keySnap, attemptsSnap, loaded] = raw;
  if (memo && loaded) memo.quizRaw = raw;
  // Without the questions nothing can be scored (never pre-fill a 0).
  const key = loaded && keySnap?.exists() ? keySnap.data().answers : null;
  const attempts = new Map();
  (attemptsSnap?.docs || []).forEach((d) => attempts.set(d.data().studentUID, { ...d.data(), id: d.id }));
  const questions = loaded || [];
  const assignment = { ...a, quiz: { ...a.quiz, questions } };
  const drawCount = a.quiz?.drawCount && a.quiz.drawCount < questions.length ? a.quiz.drawCount : 0;
  const perStudent = drawCount || questions.length;
  const submittedUIDs = new Set(ownedDocs.map((d) => d.data().studentUID));

  // Started but never submitted (closed the app, lost signal, still taking
  // it...). Shown so the teacher can let them start over.
  const unfinished = [...attempts.values()].filter((t) => !submittedUIDs.has(t.studentUID));
  const unfinishedCard = document.createElement("div");
  unfinishedCard.className = "card";
  unfinishedCard.innerHTML = `
    <strong>Quiz</strong> <span class="muted">${drawCount ? `Bank: ${questions.length} items · each student gets ${escAttr(drawCount)}` : `${questions.length} items`} · ${formatDuration(quizTimeLimitSeconds(perStudent, a.quiz?.secondsPerItem) * 1000)} time limit</span>
    ${key ? "" : `<p class="status-pending">${loaded ? "Answer key not found" : "Couldn't load the questions (press Refresh)"} - auto-check is off; grade by hand.</p>`}
    ${unfinished.length ? `<div style="margin-top:0.5rem;"><div class="muted">Started but not submitted (may still be taking it):</div>
      ${unfinished.map((t) => `<div class="quiz-unfinished">${escAttr(displayStudentName(t.studentName || t.studentUID))}
        <span class="muted">started ${t.startedAt?.toDate ? t.startedAt.toDate().toLocaleString() : ""}</span>
        <button type="button" class="secondary" data-quiz-reset-attempt="${escAttr(t.id)}">Allow retake</button></div>`).join("")}</div>` : ""}`;
  return { key, attempts, questions, assignment, overrides: new Map(), unfinishedCard };
}

// "20 items", or "30-item bank · 10 each" when students get a random draw.
function quizSizeLabel(a) {
  const n = quizCount(a);
  const d = a.quiz?.drawCount;
  const size = d && d < n ? `${escAttr(n)}-item bank · ${escAttr(d)} each` : `${escAttr(n)} items`;
  return a.quiz?.requireApp ? `${size} · 📱 app required on Android` : size;
}

// The items this student was actually shown: recorded on the submission
// (quizServed), or rebuilt from the same per-student seed for older ones.
function servedFor(s, a) {
  const all = a.quiz?.questions || [];
  if (Array.isArray(s.quizServed) && s.quizServed.length) {
    const byId = new Map(all.map((q) => [q.id, q]));
    return s.quizServed.map((id) => byId.get(id)).filter(Boolean);
  }
  return servedQuestions(all, a.quiz?.drawCount, s.studentUID + s.assignmentId);
}

function describeQuizAnswer(q, val) {
  if (val === undefined || val === null || val === "") return "<em>no answer</em>";
  if (q.type === "mc") return `${"ABCD"[Number(val)] || "?"}. ${escAttr(q.choices?.[Number(val)] ?? "")}`;
  if (q.type === "tf") return val === true ? "True" : "False";
  return escAttr(String(val));
}
function describeQuizKey(q, keyVal) {
  if (keyVal === undefined) return "?";
  if (q.type === "id") return escAttr((Array.isArray(keyVal) ? keyVal : [keyVal]).join(" / "));
  return describeQuizAnswer(q, keyVal);
}

function quizResultHtml(submissionId, s, a, quiz) {
  const { key, attempts } = quiz;
  const questions = servedFor(s, a);
  // quizServed comes from the student's device and the rules don't cap it. A
  // longer list than the bank draw is also what lowering the draw after they
  // started looks like, so it is flagged, not cut: the teacher types the score.
  const draw = Number(a.quiz?.drawCount) || 0;
  const overDraw = draw > 0 && questions.length > draw;
  const log = s.quizLog || {};
  const attempt = attempts.get(s.studentUID);
  const limitSec = quizTimeLimitSeconds(questions.length, a.quiz?.secondsPerItem);
  const flags = [];
  if (overDraw) flags.push(`&#9888; This submission lists ${questions.length} items, but this quiz gives each student ${draw}. The score is not pre-filled. Unless you lowered that number after they started, it did not come from the quiz screen.`);
  if (log.breachSubmitted) flags.push(`&#128680; Auto-submitted after ${Number(log.breaches) || 3} breaches`);
  if (log.fullscreenExits > 0) flags.push(`&#9888; Exited full screen ${Number(log.fullscreenExits)}&times;`);
  if (log.leftCount > 0) flags.push(`&#9888; Left the quiz screen ${Number(log.leftCount)}&times;`);
  if (log.splitScreen > 0) flags.push(`&#9888; Used split screen / pop-up window ${Number(log.splitScreen)}&times;`);
  if (log.secondScreen) flags.push("&#9888; Second screen connected");
  if (log.screenshotKeys > 0) flags.push(`&#9888; Pressed screenshot key ${Number(log.screenshotKeys)}&times;`);
  if (log.pasteBlocked > 0) flags.push(`&#9888; Tried to paste ${Number(log.pasteBlocked)}&times;`);
  if (log.resumes > 0) flags.push(`Reopened mid-quiz ${Number(log.resumes)}&times;`);
  if (log.timedOut) flags.push("Ran out of time (auto-submitted)");
  let timeLine = "";
  if (attempt?.startedAt?.toMillis && s.quizSubmittedAt?.toMillis) {
    const took = s.quizSubmittedAt.toMillis() - attempt.startedAt.toMillis();
    timeLine = `&#9201; ${formatDuration(took)} of ${formatDuration(limitSec * 1000)}`;
    if (took > (limitSec + QUIZ_GRACE_SECONDS) * 1000) flags.push("&#9888; Submitted after the time limit");
  } else if (!attempt) {
    flags.push("&#9888; No start record (retake allowed, or submitted outside the quiz screen)");
  }

  if (!key) {
    return `<div class="quiz-result">${timeLine ? `<span class="muted">${timeLine}</span>` : ""}
      ${flags.length ? `<div class="quiz-flags">${flags.map((f) => `<span>${f}</span>`).join("")}</div>` : ""}</div>`;
  }
  const overrides = quiz.overrides.get(submissionId) || {};
  const { score, total, perItem } = scoreQuiz(questions, key, s.quizAnswers || {}, overrides);
  if (overDraw) quizAutoScores.delete(submissionId);
  else quizAutoScores.set(submissionId, score);
  const rows = questions.map((q) => {
    const ok = perItem[q.id];
    const acceptBox = q.type === "id" && s.quizAnswers?.[q.id] && (!ok || overrides[q.id])
      ? ` <label class="qb-check"><input type="checkbox" data-quiz-accept="${escAttr(submissionId)}" data-qid="${escAttr(q.id)}" ${overrides[q.id] ? "checked" : ""} /> Accept</label>`
      : "";
    return `<li class="${ok ? "quiz-ok" : "quiz-wrong"}">
      <span class="quiz-mark">${ok ? "&#10003;" : "&#10007;"}</span> ${escAttr(q.prompt)}
      <div class="muted">Answer: ${describeQuizAnswer(q, s.quizAnswers?.[q.id])}${ok && !overrides[q.id] ? "" : ` · Correct: ${describeQuizKey(q, key[q.id])}`}${acceptBox}</div></li>`;
  }).join("");
  return `<div class="quiz-result" data-quiz-result="${escAttr(submissionId)}">
    <strong>Auto-score: <span data-quiz-score="${escAttr(submissionId)}">${score}</span> / ${total}</strong>
    ${timeLine ? ` <span class="muted">${timeLine}</span>` : ""}
    ${flags.length ? `<div class="quiz-flags">${flags.map((f) => `<span>${f}</span>`).join("")}</div>` : `<div class="muted">No cheating signals recorded.</div>`}
    <details><summary class="muted" style="cursor:pointer;">See answers</summary><ol class="quiz-answers">${rows}</ol></details>
  </div>`;
}

function wireQuizReview(list, ownedDocs, quiz) {
  // Teacher accepts a near-miss Identification answer -> re-score that row and
  // update the open score box, if any. Assigned (not addEventListener'd)
  // because #submissions-list outlives each loadSubmissions() re-render.
  list.onchange = (e) => {
    const cb = e.target.closest("[data-quiz-accept]");
    if (!cb) return;
    const subId = cb.dataset.quizAccept;
    const ov = { ...(quiz.overrides.get(subId) || {}) };
    if (cb.checked) ov[cb.dataset.qid] = true; else delete ov[cb.dataset.qid];
    quiz.overrides.set(subId, ov);
    const s = ownedDocs.find((d) => d.id === subId)?.data();
    const { score } = scoreQuiz(s ? servedFor(s, quiz.assignment) : quiz.questions, quiz.key, s?.quizAnswers || {}, ov);
    if (quizAutoScores.has(subId)) quizAutoScores.set(subId, score);
    const scoreEl = list.querySelector(`[data-quiz-score="${CSS.escape(subId)}"]`);
    if (scoreEl) scoreEl.textContent = score;
    if (!quizAutoScores.has(subId)) return; // not pre-filled - see quizResultHtml
    const box = el(`score-${subId}`);
    if (box) box.value = score;
  };
  const resetAttempt = (attemptId) => deleteDoc(doc(db, "quizAttempts", attemptId)).catch((err) => {
    console.error("couldn't delete quiz attempt:", err);
  });
  list.querySelectorAll("[data-quiz-retake]").forEach((b) =>
    b.addEventListener("click", async () => {
      const s = ownedDocs.find((d) => d.id === b.dataset.quizRetake)?.data();
      if (!s) return;
      if (!confirm(`Let ${s.studentName || "this student"} take the quiz again? Their current answers and score are deleted.`)) return;
      const done = await runGuarded(b, "Couldn't reset the quiz. Please try again.", async () => {
        await deleteDoc(doc(db, "submissions", b.dataset.quizRetake));
        await touchStudentSubs(s.studentUID, subsMemo?.aDoc?.data()?.sectionId);
        const attempt = quiz.attempts.get(s.studentUID);
        if (attempt) await resetAttempt(attempt.id);
      });
      if (!done) return;
      toast("Done - the student can start the quiz again.");
      loadSubmissions();
    }));
  list.querySelectorAll("[data-quiz-reset-attempt]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("Let this student start the quiz over? If they're still taking it right now, their current try is lost.")) return;
      b.disabled = true;
      await resetAttempt(b.dataset.quizResetAttempt);
      loadSubmissions();
    }));
}

async function runAiCheck(submissionId) {
  const btn = document.querySelector(`[data-ai="${CSS.escape(submissionId)}"]`);
  if (btn) { btn.disabled = true; btn.textContent = "Checking..."; }
  try {
    const subRef = doc(db, "submissions", submissionId);
    const submission = (await getDoc(subRef)).data();
    const assignment = (await getDoc(doc(db, "assignments", submission.assignmentId))).data();

    const aiDraft = await runRubricCheck({
      link: submission.link,
      photoData: submission.photoData,
      rubric: assignment.rubric,
      linkType: assignment.allowedFileTypes,
      rubricReferenceLink: assignment.rubricReferenceLink,
    });

    await updateDoc(subRef, {
      aiDraft,
      status: "ai-drafted",
      aiCheckedAt: Date.now(),
    });
    loadSubmissions();
  } catch (e) {
    alert("AI check failed: " + e.message);
    if (btn) { btn.disabled = false; btn.textContent = "Run AI Check"; }
  }
}

// Renders the archived returned-versions for one submission into
// #attempts-${submissionId}. Read only on demand (details expand), owner-scoped
// like every other teacher read; sorted newest-first client-side so no
// composite index is needed. Best-effort: any read error shows a friendly line
// rather than breaking the review card.
async function renderPreviousAttempts(submissionId, assignmentId, a) {
  const host = el(`attempts-${submissionId}`);
  if (!host) return;
  try {
    const snap = await getDocs(ownerScopedQuery("submissionAttempts", where("submissionId", "==", submissionId)));
    const attempts = snap.docs.map((d) => d.data()).sort((a, b) => (b.returnedAt || 0) - (a.returnedAt || 0));
    if (attempts.length === 0) {
      host.innerHTML = `<p class="muted">No previous attempts yet — the first time you return this for revision, the version you send back is saved here.</p>`;
      return;
    }
    host.innerHTML = attempts.map((att, i) => {
      const when = att.returnedAt ? new Date(att.returnedAt).toLocaleString() : "";
      const attLink = isHttpUrl(att.link) ? String(att.link).trim() : "";
      const embedUrl = attLink ? toEmbedUrl(attLink) : null;
      const attPages = (att.photoPages || []).filter(isImageDataUrl);
      const work = attPages.length > 0
        ? `<div class="photo-thumbs">${attPages.map((p, n) => `<button type="button" class="photo-thumb-btn" data-photo-src="${escAttr(p)}" title="previous attempt - page ${n + 1}"><img src="${escAttr(p)}" /></button>`).join("")}</div>`
        : att.code
          ? codeBlockHtml(att.code, CODE_LANGS[langOf(a)].hl) + (att.codeOutput ? `<div class="muted">Saved output</div><pre class="code-output">${escAttr(att.codeOutput)}</pre>` : "")
          : att.link
            ? (embedUrl
              ? `<iframe src="${escAttr(embedUrl)}" class="submission-preview"></iframe>`
              : attLink
                ? `<div class="muted"><a href="${escAttr(attLink)}" target="_blank" rel="noopener">${escAttr(attLink)}</a></div>`
                : `<div class="muted">${escAttr(att.link)}</div>`)
            : `<div class="muted">(no work saved)</div>`;
      return `<div class="card" style="margin-bottom:0.5rem;">
        <strong>Attempt ${attempts.length - i}</strong> <span class="muted">returned ${when}</span>
        <div class="muted">Returned with: ${escAttr(att.score ?? "—")}${att.feedback ? " · " + escAttr(att.feedback) : ""}</div>
        ${work}
      </div>`;
    }).join("");
    highlightWithin(host);
  } catch (err) {
    host.innerHTML = `<p class="muted">Couldn't load previous attempts right now.</p>`;
    console.error("previous-attempts read failed:", err);
  }
}

// Why a grade typed for `opened` must not be saved over what is stored now:
// the student removed the work, or sent a different version. "" = safe to save.
async function staleReviewReason(ref, opened) {
  let now = null;
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) now = snap.data();
  } catch (err) {
    // A removed doc reads as permission-denied: the rules have no owner to check.
    if (err?.code !== "permission-denied") throw err;
  }
  if (!now) return "The student removed this submission, so nothing was saved.";
  if ((now.submittedAt ?? null) !== (opened.submittedAt ?? null)) {
    return "The student changed this work after you opened it, so nothing was saved. Open it again to check the new version.";
  }
  return "";
}

async function openReview(submissionId) {
  const ref = doc(db, "submissions", submissionId);
  const snap = await getDoc(ref);
  const s = snap.data();
  const a = (await getDoc(doc(db, "assignments", s.assignmentId))).data();
  const container = el(`detail-${submissionId}`);

  const isQuiz = a.allowedFileTypes === "quiz";
  const draft = s.finalGrade || { score: isQuiz ? (quizAutoScores.get(submissionId) ?? "") : "", feedback: "" };
  // Late-resubmission penalty: each Return for revision lowers this
  // submission's max by 10 (js/grading.js). Old docs have no returnCount = 0.
  const cap = maxAfterReturns(a.totalPoints, s.returnCount);
  const capNote = penaltyNote(a.totalPoints, s.returnCount);
  const draftScore = draft.score === "" || draft.score == null ? "" : Math.min(Number(draft.score), cap);
  const rubricEmbedUrl = a.rubricReferenceLink ? toEmbedUrl(a.rubricReferenceLink) : null;
  const rubricBlock = a.rubricReferenceLink
    ? `<label>Your rubric (reference)</label>
       ${rubricEmbedUrl
         ? `<iframe src="${escAttr(rubricEmbedUrl)}" class="submission-preview"></iframe>`
         : isHttpUrl(a.rubricReferenceLink)
         ? `<div class="muted"><a href="${escAttr(a.rubricReferenceLink)}" target="_blank" rel="noopener">${escAttr(a.rubricReferenceLink)}</a></div>`
         : `<div class="muted">${escAttr(a.rubricReferenceLink)}</div>`}`
    : "";

  container.innerHTML = `
    <div class="card">
      ${rubricBlock}
      <label>Score (out of ${escAttr(a.totalPoints)})</label>
      ${capNote ? `<div class="status-returned" data-cap-note style="margin-bottom:0.3rem;">${capNote}</div>` : ""}
      <input type="number" id="score-${escAttr(submissionId)}" min="0" max="${cap}" value="${draftScore}" />
      <label>Feedback</label>
      <textarea id="feedback-${escAttr(submissionId)}" rows="3">${escAttr(draft.feedback || "")}</textarea>
      <button data-publish="${escAttr(submissionId)}">Publish to student</button>
      ${isQuiz ? `<div class="muted" style="margin-top:0.4rem; font-size:0.85em;">${quizAutoScores.has(submissionId) ? `Score is pre-filled from the auto-check (including any answers you ticked "Accept").` : "Score is not pre-filled - check the answers and type it."} Publish shows the score to the student - correct answers stay hidden.</div>`
        : `<button type="button" class="secondary" data-return="${escAttr(submissionId)}">Return for revision</button>
      <div class="muted" style="margin-top:0.4rem; font-size:0.85em;">Return for revision unlocks editing for the student to redo the work; Publish finalizes the grade and locks it.</div>`}
      <details data-attempts="${escAttr(submissionId)}" style="margin-top:0.6rem;">
        <summary class="muted" style="cursor:pointer;">Previous attempts</summary>
        <div id="attempts-${escAttr(submissionId)}" style="margin-top:0.5rem;"><p class="muted">Loading…</p></div>
      </details>
    </div>`;

  // Load the returned-version history only when the teacher expands it (keeps
  // it off the normal review read path). Fires once, then leaves the rendered
  // list in place.
  const attemptsDetails = container.querySelector(`[data-attempts="${CSS.escape(submissionId)}"]`);
  if (attemptsDetails) {
    attemptsDetails.addEventListener("toggle", () => {
      if (attemptsDetails.open && !attemptsDetails.dataset.loaded) {
        attemptsDetails.dataset.loaded = "true";
        renderPreviousAttempts(submissionId, s.assignmentId, a);
      }
    }, { once: false });
  }

  // <input max> only styles the field - it doesn't block typing or block a
  // programmatic .value read, so an over-max score would otherwise save
  // silently. Shared check for both buttons below.
  function readValidScore({ requireValue = false } = {}) {
    const raw = String(el(`score-${submissionId}`).value).trim();
    // A blank box must never publish as 0 - that would silently record a zero.
    if (requireValue && raw === "") {
      alert("Type a score before publishing (use 0 if the student really earned none).");
      return null;
    }
    const score = Number(raw) || 0;
    if (score < 0 || score > cap) {
      alert(capNote
        ? `Score must be between 0 and ${cap} for this submission - ${capNote}.`
        : `Score must be between 0 and ${a.totalPoints}.`);
      return null;
    }
    return score;
  }

  container.querySelector(`[data-publish]`).addEventListener("click", async () => {
    const score = readValidScore({ requireValue: true });
    if (score === null) return;
    const btn = container.querySelector(`[data-publish]`);
    const published = {
      finalGrade: {
        score,
        feedback: el(`feedback-${submissionId}`).value,
      },
      status: "published",
      publishedAt: Date.now(),
    };
    let stale = "";
    const done = await runGuarded(btn, "Couldn't publish the grade. Check your connection and try again.", async () => {
      btn.textContent = "Saving...";
      stale = await staleReviewReason(ref, s);
      if (stale) return;
      await updateDoc(ref, published);
      await touchStudentSubs(s.studentUID, a.sectionId);
    });
    if (!done) return;
    if (stale) { alert(stale); loadSubmissions(); refreshNotifications(); return; }
    alert("Published — the student can now see their grade and feedback.");
    // Re-render + bell from memory (no re-read of the class) - see subsMemo.
    resolvedLocally.add(submissionId);
    loadSubmissions({ reuse: true, patch: { id: submissionId, data: published } });
    refreshNotifications({ local: true });
  });

  // Sends the submission back to the student to redo instead of grading it -
  // reuses the same score/feedback boxes so the teacher can leave a note on
  // what needs fixing. Student side then deletes and resubmits, same as the
  // existing pending-submission "Remove" flow.
  container.querySelector(`[data-return]`)?.addEventListener("click", async () => {
    const score = readValidScore();
    if (score === null) return;
    const btn = container.querySelector(`[data-return]`);
    const feedback = el(`feedback-${submissionId}`).value;
    const returned = {
      finalGrade: { score, feedback },
      status: "returned",
      returnedAt: Date.now(),
    };
    // returnCount drives the -10 max penalty; increment() on the server, a
    // plain number for the in-memory patch (never cache the sentinel).
    const nextCount = (Number(s.returnCount) || 0) + 1;
    let stale = "";
    const done = await runGuarded(btn, "Couldn't return the work. Check your connection and try again.", async () => {
      btn.textContent = "Saving...";
      stale = await staleReviewReason(ref, s);
      if (stale) return;
      await updateDoc(ref, { ...returned, returnCount: increment(1) });
      await touchStudentSubs(s.studentUID, a.sectionId);
      // Archive the version being sent back so both attempts survive (shown
      // under "Previous attempts", see renderPreviousAttempts). Written only
      // AFTER the return succeeded, so a failed return leaves no orphan
      // snapshot. Best-effort: a missing collection rule (not yet deployed)
      // must never fail the return. Each attempt is its own doc, so photo
      // pages stay under the 1MiB per-doc cap.
      try {
        await addDoc(collection(db, "submissionAttempts"), {
          submissionId,
          assignmentId: s.assignmentId,
          studentUID: s.studentUID,
          studentName: s.studentName || "",
          ownerEmail: s.ownerEmail || a.ownerEmail || ADMIN_EMAIL,
          link: s.link || "",
          code: s.code || "",
          codeOutput: s.codeOutput || "",
          photoPages: s.photoPages || (s.photoData ? [s.photoData] : []),
          score,
          feedback,
          submittedAt: s.submittedAt || null,
          returnedAt: returned.returnedAt,
        });
      } catch (err) {
        console.error("couldn't archive returned attempt (returned anyway):", err);
      }
    });
    if (!done) return;
    if (stale) { alert(stale); loadSubmissions(); refreshNotifications(); return; }
    alert(`Returned for revision — the student can now redo and resubmit.\nTheir max score for this work is now ${maxAfterReturns(a.totalPoints, nextCount)} of ${a.totalPoints} (−${RETURN_PENALTY} per return).`);
    resolvedLocally.add(submissionId);
    loadSubmissions({ reuse: true, patch: { id: submissionId, data: { ...returned, returnCount: nextCount } } });
    refreshNotifications({ local: true });
  });
}

// ---------- roster (per-section, seeds the Records grid's rows) ----------
let rosterPreviewNames = [];

// DepEd names are "Surname, First Name M.I." - the comma is part of the
// name, not a separator, so this only splits on newlines (pasting a Class
// Record's name column gives one line per cell anyway). A pasted MALE/
// FEMALE section label tags every name after it with that gender, until
// the next label - matches a real Class Record's layout exactly, so no
// separate gender input is needed. Also strips a leading row number
// ("1 " / "1.") that comes along for free when copy-pasting from a sheet.
const ROSTER_JUNK_LINES = new Set(["name", "names"]);

// Best-effort match for two spellings of the same student ("Tranks Amir
// B." vs "TRANKZ AMIR BUIZA") - strips accents/case/punctuation, then
// requires an exact surname match (the part before the comma) plus a
// close first-given-name match, so same-surname classmates (two
// different "Costales" students, common in a Filipino class list) don't
// false-positive on surname alone.
function normalizeRosterName(raw) {
  const noAccents = raw.normalize("NFD").replace(/[̀-ͯ]/g, "");
  const [surnamePart, ...rest] = noAccents.split(",");
  const clean = (s) => s.toLowerCase().replace(/[^a-z\s]/g, "").trim().replace(/\s+/g, " ");
  return { surname: clean(surnamePart || ""), given: clean(rest.join(",")) };
}

function levenshtein(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

function findLikelyDuplicate(candidateName, existingNames) {
  const cand = normalizeRosterName(candidateName);
  const candFirst = cand.given.split(" ")[0] || "";
  if (!cand.surname || !candFirst) return null;
  for (const existing of existingNames) {
    const ex = normalizeRosterName(existing);
    const exFirst = ex.given.split(" ")[0] || "";
    if (ex.surname !== cand.surname || !exFirst) continue;
    if (exFirst === candFirst || levenshtein(exFirst, candFirst) <= 2) return existing;
  }
  return null;
}

let pendingDuplicateReview = []; // { name, gender, matchedExisting }

function addRosterNames(text) {
  let currentGender = "";
  const candidates = [];
  for (const rawLine of text.split(/\n/)) {
    const line = rawLine.replace(/^\s*\d+[.)]?\s+/, "").trim();
    if (!line) continue;
    const lower = line.toLowerCase();
    if (lower === "male" || lower === "female") {
      currentGender = lower === "male" ? "Male" : "Female";
      continue;
    }
    if (ROSTER_JUNK_LINES.has(lower)) continue;
    // Normalize casing on the way in - the teacher's two source lists
    // (Class Record excerpt vs. a full-caps list) disagreed on case,
    // which is exactly the kind of surface difference that made 15 real
    // students look like 30 in this session's report. Uppercasing here
    // keeps every roster name (and, downstream, the Records grid and
    // join-name picker) visually consistent regardless of paste source.
    candidates.push({ name: line.toUpperCase(), gender: currentGender });
  }
  const seen = new Set(rosterPreviewNames.map((r) => r.name.toLowerCase()));
  const existingNames = rosterPreviewNames.map((r) => r.name);
  for (const c of candidates) {
    const key = c.name.toLowerCase();
    if (seen.has(key)) continue;
    const match = findLikelyDuplicate(c.name, [...existingNames, ...pendingDuplicateReview.map((p) => p.name)]);
    if (match) {
      pendingDuplicateReview.push({ ...c, matchedExisting: match });
      continue;
    }
    seen.add(key);
    existingNames.push(c.name);
    rosterPreviewNames.push(c);
  }
  renderRosterPreview();
  renderDuplicateReview();
}
el("roster-add-manual").addEventListener("click", () => {
  const textarea = el("roster-manual-names");
  addRosterNames(textarea.value);
  textarea.value = "";
});

el("roster-config-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = el("roster-message");
  msg.textContent = "";
  el("roster-preview").innerHTML = "";
  try {
    const file = el("roster-file").files[0];
    if (!file) throw new Error("Choose a file first.");
    await loadScriptOnce(XLSX_CDN_URL);
    const rows = await loadWorkbook(file, {
      sheet: el("roster-sheet").value,
      nameCol: el("roster-name-col").value,
      dataStartRow: el("roster-start-row").value,
    });
    if (rows.length === 0) {
      throw new Error("No names found there - check the sheet name, column letter, and start row.");
    }
    rosterPreviewNames = rows.map((r) => ({ name: r.name.toUpperCase(), gender: "" }));
    renderRosterPreview();
  } catch (err) {
    msg.textContent = err.message;
  }
});

function renderRosterPreview() {
  const container = el("roster-preview");
  const rows = rosterPreviewNames.map((r, i) => `
    <tr><td>${i + 1}</td><td>${escAttr(r.name || "")}</td><td>
      <select data-gender-index="${i}">
        <option value="" ${r.gender ? "" : "selected"}>—</option>
        <option value="Male" ${r.gender === "Male" ? "selected" : ""}>Male</option>
        <option value="Female" ${r.gender === "Female" ? "selected" : ""}>Female</option>
      </select>
    </td><td><button type="button" class="secondary" data-remove-name="${i}">Remove</button></td></tr>`).join("");

  container.innerHTML = `
    <p class="muted">${rosterPreviewNames.length} name(s) in the list. Remove any that aren't actual students, then save.</p>
    <table class="records-grid"><thead><tr><th>#</th><th>Name</th><th>Gender</th><th></th></tr></thead><tbody>${rows}</tbody></table>
    <button id="roster-save" style="margin-top:0.75rem;">Save Roster (${rosterPreviewNames.length})</button>`;

  container.querySelectorAll("[data-gender-index]").forEach((sel) => {
    sel.addEventListener("change", () => {
      rosterPreviewNames[Number(sel.dataset.genderIndex)].gender = sel.value;
    });
  });

  container.querySelectorAll("[data-remove-name]").forEach((b) => {
    b.addEventListener("click", () => {
      rosterPreviewNames.splice(Number(b.dataset.removeName), 1);
      renderRosterPreview();
    });
  });

  el("roster-save").addEventListener("click", async () => {
    const saved = await runGuarded(el("roster-save"), "Couldn't save the class list. Please try again.",
      () => saveRoster(state.sectionId, rosterPreviewNames));
    if (!saved) return;
    el("roster-message").textContent = `Saved ${rosterPreviewNames.length} name(s) to this section's roster.`;
    el("roster-preview").innerHTML = "";
    pendingDuplicateReview = [];
    el("roster-duplicate-review").innerHTML = "";
  });
}

function renderDuplicateReview() {
  const container = el("roster-duplicate-review");
  if (pendingDuplicateReview.length === 0) {
    container.innerHTML = "";
    return;
  }
  container.innerHTML = `
    <p class="muted">These look like they might already be on the list under a different spelling - review before adding:</p>
    ${pendingDuplicateReview.map((p, i) => `
      <div class="card">
        <p>New: <strong>${escAttr(p.name)}</strong></p>
        <p class="muted">Looks like: <strong>${escAttr(p.matchedExisting)}</strong> (already in the list)</p>
        <button type="button" class="secondary" data-dup-add="${i}">Add anyway (different person)</button>
        <button type="button" data-dup-skip="${i}">Skip (same person)</button>
      </div>`).join("")}`;

  container.querySelectorAll("[data-dup-add]").forEach((b) =>
    b.addEventListener("click", () => {
      const i = Number(b.dataset.dupAdd);
      const { matchedExisting, ...entry } = pendingDuplicateReview[i];
      rosterPreviewNames.push(entry);
      pendingDuplicateReview.splice(i, 1);
      renderRosterPreview();
      renderDuplicateReview();
    }));
  container.querySelectorAll("[data-dup-skip]").forEach((b) =>
    b.addEventListener("click", () => {
      pendingDuplicateReview.splice(Number(b.dataset.dupSkip), 1);
      renderDuplicateReview();
    }));
}

// ---------- master lists management (Student Lists header view) ----------
// ---------- Quizzes tab (sidebar) ----------
// Every quiz across the viewed teacher's classes, grouped Subject > Section,
// plus a class picker that jumps to that section's Create card with the Quiz
// type already picked. Built from the same cached owner-scoped reads the
// notification/pending badges use - no new query shapes.
async function openQuizzes() {
  show("view-quizzes");
  const host = el("quizzes-overview");
  host.innerHTML = '<p class="muted">Loading&hellip;</p>';
  try {
    const [subjectsSnap, sectionsSnap, assignSnap, counts] = await Promise.all([
      cachedOwnerDocs("subjects", "subjects"),
      cachedOwnerDocs("sections", "sections"),
      cachedOwnerDocs("assignments", "assignments"),
      getPendingCounts(),
    ]);
    const subjects = new Map(subjectsSnap.docs.map((d) => [d.id, d.data()]));
    const sections = sectionsSnap.docs
      .map((d) => ({ ...d.data(), id: d.id }))
      .filter((sec) => subjects.has(sec.subjectId) && !subjects.get(sec.subjectId).archived)
      .sort((x, y) => (subjects.get(x.subjectId).name || "").localeCompare(subjects.get(y.subjectId).name || "")
        || (x.sectionName || "").localeCompare(y.sectionName || ""));
    const sectionById = new Map(sections.map((sec) => [sec.id, sec]));

    el("quiz-new-section").innerHTML = sections.length
      ? sections.map((sec) => `<option value="${escAttr(sec.id)}">${escAttr(subjects.get(sec.subjectId).name || "")} · ${escAttr(sec.sectionName || "")}</option>`).join("")
      : '<option value="">No classes yet - add a subject and section first</option>';
    el("quiz-new-go").disabled = sections.length === 0;

    const quizzes = assignSnap.docs
      .filter((d) => d.data().allowedFileTypes === "quiz" && d.data().type !== "material" && sectionById.has(d.data().sectionId));
    if (quizzes.length === 0) {
      host.innerHTML = '<p class="muted">No quizzes yet. Pick a class above and click + New quiz.</p>';
      return;
    }
    const toMs = (v) => Number(v?.toMillis ? v.toMillis() : v) || 0;
    const bySection = new Map();
    quizzes.sort((x, y) => toMs(y.data().createdAt) - toMs(x.data().createdAt)).forEach((d) => {
      const sid = d.data().sectionId;
      if (!bySection.has(sid)) bySection.set(sid, []);
      bySection.get(sid).push(d);
    });
    host.innerHTML = sections.filter((sec) => bySection.has(sec.id)).map((sec) => `
      <div class="card">
        <strong>${escAttr(subjects.get(sec.subjectId).name || "")}</strong> <span class="muted">· ${escAttr(sec.sectionName || "")}</span>
        ${bySection.get(sec.id).map((d) => {
          const a = d.data();
          const meta = [quizSizeLabel(a), `${escAttr(a.quiz?.secondsPerItem || 60)}s each`,
            a.dueDate ? `Due ${escAttr(a.dueDate)}` : "No due date"].join(" · ");
          return `<div class="assign-row">
            <div class="assign-main">
              <div class="assign-title"><span class="chip chip-todo">&#128221; Quiz</span>
                <strong>${escAttr(a.title || "(untitled)")}</strong>
                ${pendingBadge(counts.byAssignment.get(d.id), `${sec.subjectId}|${sec.id}|${d.id}`)}</div>
              <div class="muted assign-meta">${meta}</div>
            </div>
            <div class="assign-actions">
              <button type="button" data-quiz-open="${escAttr(d.id)}" data-subject="${escAttr(sec.subjectId)}" data-section="${escAttr(sec.id)}">Open results</button>
              <button type="button" class="secondary" data-quiz-remove="${escAttr(d.id)}" data-section="${escAttr(sec.id)}" data-title="${escAttr(a.title || "")}">Remove</button>
            </div>
          </div>`;
        }).join("")}
      </div>`).join("");
    host.querySelectorAll("[data-quiz-open]").forEach((b) =>
      b.addEventListener("click", async () => {
        if ((await openSubject(b.dataset.subject)).stale) return;
        if ((await openSection(b.dataset.section)).stale) return;
        await openAssignment(b.dataset.quizOpen);
      }));
    // Same typed-name guard + cascade as the section list's Delete (answers,
    // quizAttempts and quizKeys go with it); touchSection tells students.
    host.querySelectorAll("[data-quiz-remove]").forEach((b) =>
      b.addEventListener("click", async () => {
        const ok = confirmByTyping(
          "Delete this quiz? This also deletes every student's answers and score for it.",
          b.dataset.title
        );
        if (!ok) return;
        b.disabled = true;
        try {
          await cascadeDeleteAssignment(b.dataset.quizRemove);
          await touchSection(b.dataset.section, { deleted: [b.dataset.quizRemove] });
        } catch (err) {
          console.error(err);
          alert("Couldn't delete the quiz: " + friendlyError(err));
          b.disabled = false;
          return;
        }
        openQuizzes();
      }));
  } catch (err) {
    console.error("quizzes tab failed:", err);
    host.innerHTML = '<p class="muted">Couldn\'t load your quizzes right now - try Refresh.</p>';
    return { done: err };
  }
}

el("quiz-new-go").addEventListener("click", async () => {
  const sectionId = el("quiz-new-section").value;
  if (!sectionId) return;
  const sec = (await getDoc(doc(db, "sections", sectionId))).data();
  if ((await openSubject(sec.subjectId)).stale) return;
  if ((await openSection(sectionId)).stale) return;
  const createCard = el("create-type-choice").closest("details");
  if (createCard) createCard.open = true;
  resetCreateType();
  setCreateType("quiz");
  createCard?.scrollIntoView({ behavior: "smooth", block: "start" });
});

async function openMasterLists() {
  show("view-master-lists");
  return { done: loadMasterLists() };
}
el("toggle-master-lists").addEventListener("click", openMasterLists);
el("back-from-master-lists").addEventListener("click", () => { show("view-subjects"); loadSubjects(); });

// Accepts three shapes, matching how a teacher realistically has this data:
//   - "Name, email" (one comma-separated line)
//   - "Name\temail" (spreadsheet Name/Email columns pasted)
//   - Name on one line, email on the next (numbered class lists paste this way)
// Leading "1." / "1)" numbering is stripped off names.
function parseMasterListPaste(text) {
  const EMAIL_RE = /[^\s,]+@[^\s,]+\.[^\s,]+/;
  const stripNum = (s) => s.replace(/^\s*\d+[.)]\s*/, "").trim();
  const out = [];
  let pendingName = ""; // a name-only line waiting for an email on a later line
  for (const rawLine of text.split(/\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.includes("\t")) {
      const [name, email] = line.split("\t").map((s) => s.trim());
      if (name && email) out.push({ name: stripNum(name).toUpperCase(), email: email.toLowerCase() });
      pendingName = "";
      continue;
    }
    const match = line.match(EMAIL_RE);
    if (!match) {
      pendingName = stripNum(line);
      continue;
    }
    const email = match[0].toLowerCase();
    // Prefer a name on the same line (before the email); else use the
    // preceding name-only line.
    const name = stripNum(line.slice(0, match.index).replace(/,\s*$/, "").trim()) || pendingName;
    pendingName = "";
    if (name) out.push({ name: name.toUpperCase(), email });
  }
  return out;
}

let masterListPreviewStudents = [];
el("master-list-add-manual").addEventListener("click", () => {
  const textarea = el("master-list-manual-paste");
  const parsed = parseMasterListPaste(textarea.value);
  const seen = new Set(masterListPreviewStudents.map((s) => s.email));
  for (const p of parsed) {
    if (seen.has(p.email)) continue;
    seen.add(p.email);
    masterListPreviewStudents.push({ ...p, gender: "" });
  }
  textarea.value = "";
  renderMasterListPreview();
});

function renderMasterListPreview() {
  const container = el("master-list-preview");
  if (masterListPreviewStudents.length === 0) {
    container.innerHTML = "";
    return;
  }
  const rows = masterListPreviewStudents.map((s, i) => `
    <tr><td>${i + 1}</td><td>${escAttr(s.name || "")}</td><td>${escAttr(s.email || "")}</td><td>
      <button type="button" class="secondary" data-remove-master-preview="${i}">Remove</button>
    </td></tr>`).join("");
  container.innerHTML = `
    <p class="muted">${masterListPreviewStudents.length} student(s) parsed. Remove any that aren't actual students, then save.</p>
    <table class="records-grid"><thead><tr><th>#</th><th>Name</th><th>Email</th><th></th></tr></thead><tbody>${rows}</tbody></table>
    <button id="master-list-save" style="margin-top:0.75rem;">Save List (${masterListPreviewStudents.length})</button>`;

  container.querySelectorAll("[data-remove-master-preview]").forEach((b) =>
    b.addEventListener("click", () => {
      masterListPreviewStudents.splice(Number(b.dataset.removeMasterPreview), 1);
      renderMasterListPreview();
    }));

  el("master-list-save").addEventListener("click", async () => {
    const name = el("new-master-list-name").value.trim();
    if (!name) {
      el("master-list-message").textContent = "Name this list first.";
      return;
    }
    await addDoc(collection(db, "masterLists"), {
      ownerEmail: state.viewAsEmail,
      name,
      students: masterListPreviewStudents,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    el("master-list-message").textContent = `Saved "${name}" with ${masterListPreviewStudents.length} students.`;
    masterListPreviewStudents = [];
    el("master-list-preview").innerHTML = "";
    el("new-master-list-name").value = "";
    loadMasterLists();
  });
}

async function loadMasterLists() {
  el("not-responding-overview").innerHTML = '<p class="muted">Checking activity status...</p>';
  getEnrollmentNotRespondingOverview().then((data) => {
    el("not-responding-overview").innerHTML = renderNotRespondingOverview(data);
  });
  const lists = await getMasterLists();
  const container = el("master-lists-list");
  container.innerHTML = lists.length
    ? lists.map((l) => `
      <div class="card">
        <strong id="master-list-name-${escAttr(l.id)}">${escAttr(l.name)}</strong>
        <span class="muted"> — ${l.students.length} student${l.students.length === 1 ? "" : "s"}</span>
        <div id="master-list-name-edit-${escAttr(l.id)}"></div>
        <div style="margin-top:0.5rem;">
          <button class="secondary" data-edit-master-list-name="${escAttr(l.id)}">Rename</button>
          <button class="secondary" data-toggle-master-list-students="${escAttr(l.id)}">View / Edit students</button>
          <button class="secondary" data-refresh-master-list="${escAttr(l.id)}">Refresh names</button>
          <button class="secondary" data-dedupe-master-list="${escAttr(l.id)}">Remove duplicates</button>
          <button class="danger icon" data-delete-master-list="${escAttr(l.id)}" title="Delete list" aria-label="Delete list">×</button>
        </div>
        <div id="master-list-students-${escAttr(l.id)}"></div>
      </div>`).join("")
    : '<p class="muted">No saved lists yet.</p>';

  container.querySelectorAll("[data-edit-master-list-name]").forEach((b) =>
    b.addEventListener("click", () => {
      const listId = b.dataset.editMasterListName;
      const list = lists.find((l) => l.id === listId);
      const holder = el(`master-list-name-edit-${listId}`);
      holder.innerHTML = `<input id="master-list-name-input-${escAttr(listId)}" value="${escAttr(list.name)}" style="width:auto; display:inline-block;" /><button data-save-master-list-name>Save</button>`;
      holder.querySelector("[data-save-master-list-name]").addEventListener("click", async () => {
        const name = el(`master-list-name-input-${listId}`).value.trim();
        if (!name) return;
        await updateDoc(doc(db, "masterLists", listId), { name, updatedAt: serverTimestamp() });
        toast("Renamed.");
        loadMasterLists();
      });
    }));

  container.querySelectorAll("[data-toggle-master-list-students]").forEach((b) =>
    b.addEventListener("click", () => {
      const listId = b.dataset.toggleMasterListStudents;
      const list = lists.find((l) => l.id === listId);
      renderMasterListStudentsEditor(listId, list.students);
    }));

  container.querySelectorAll("[data-refresh-master-list]").forEach((b) =>
    b.addEventListener("click", async () => {
      b.disabled = true;
      const changed = await refreshMasterListNames(b.dataset.refreshMasterList);
      alert(changed > 0 ? `Refreshed ${changed} name${changed === 1 ? "" : "s"}.` : "All names already up to date.");
      loadMasterLists();
    }));

  container.querySelectorAll("[data-dedupe-master-list]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm("Remove exact duplicates (same email, or same name when no email)? Keeps the first of each. Look-alikes with a different email or middle initial are flagged for you to review, not auto-removed.")) return;
      b.disabled = true;
      const listId = b.dataset.dedupeMasterList;
      const removed = await dedupeMasterList(listId);
      const suspects = await findMasterListSuspects(listId);
      if (suspects.length) {
        renderMasterListSuspects(listId, suspects, removed);
      } else {
        alert(removed > 0 ? `Removed ${removed} duplicate${removed === 1 ? "" : "s"}. No look-alikes to review.` : "No duplicates found.");
        loadMasterLists();
      }
    }));

  container.querySelectorAll("[data-delete-master-list]").forEach((b) =>
    b.addEventListener("click", async () => {
      const listId = b.dataset.deleteMasterList;
      const list = lists.find((l) => l.id === listId);
      const ok = confirm(`Delete the student list "${list.name}"? This only deletes the saved list — it doesn't affect anyone already enrolled or invited.`);
      if (!ok) return;
      await deleteDoc(doc(db, "masterLists", listId));
      toast("Deleted.");
      loadMasterLists();
    }));
}

// Toggles an inline editable table for one list's students - a fresh
// in-memory draft each time it's opened, discarded (not saved) if the
// panel is collapsed again without hitting Save.
function renderMasterListStudentsEditor(listId, students) {
  const container = el(`master-list-students-${listId}`);
  if (container.dataset.open === "true") {
    container.innerHTML = "";
    container.dataset.open = "false";
    return;
  }
  container.dataset.open = "true";
  const draft = students.map((s) => ({ ...s }));

  const render = () => {
    container.innerHTML = `
      <table class="records-grid"><thead><tr><th>#</th><th>Name</th><th>Email</th><th></th></tr></thead><tbody>
        ${draft.map((s, i) => `<tr><td>${i + 1}</td><td>${escAttr(s.name || "")}</td><td>${escAttr(s.email || "")}</td><td>
          <button type="button" class="secondary" data-remove-student="${i}">Remove</button>
        </td></tr>`).join("")}
      </tbody></table>
      <div style="margin-top:0.5rem;">
        <input id="add-student-name-${escAttr(listId)}" placeholder="Name" style="width:auto; display:inline-block;" />
        <input id="add-student-email-${escAttr(listId)}" placeholder="Email" style="width:auto; display:inline-block;" />
        <button type="button" id="add-student-btn-${escAttr(listId)}">+ Add</button>
      </div>
      <button id="save-master-list-students-${escAttr(listId)}" style="margin-top:0.5rem;">Save changes</button>`;

    el(`add-student-btn-${listId}`).addEventListener("click", () => {
      const name = el(`add-student-name-${listId}`).value.trim().toUpperCase();
      const email = el(`add-student-email-${listId}`).value.trim().toLowerCase();
      if (!name || !email) return;
      draft.push({ name, email, gender: "" });
      render();
    });
    container.querySelectorAll("[data-remove-student]").forEach((b) =>
      b.addEventListener("click", () => { draft.splice(Number(b.dataset.removeStudent), 1); render(); }));
    el(`save-master-list-students-${listId}`).addEventListener("click", async () => {
      await updateDoc(doc(db, "masterLists", listId), { students: draft, updatedAt: serverTimestamp() });
      toast("Saved.");
      loadMasterLists();
    });
  };
  render();
}

// Renders the suspected-duplicate review panel into the list's students
// container: each look-alike group with a per-row Remove. Re-queries after
// every removal so groups stay accurate; closes back to the full list once
// nothing ambiguous remains or the teacher hits Done.
function renderMasterListSuspects(listId, groups, removedCount) {
  const container = el(`master-list-students-${listId}`);
  container.dataset.open = "true";
  const intro = removedCount > 0 ? `Removed ${removedCount} exact duplicate${removedCount === 1 ? "" : "s"}. ` : "";
  container.innerHTML = `
    <p class="muted" style="margin-top:0.5rem;">${intro}Possible same-person entries below (different email or middle initial) — <strong>not</strong> auto-removed. Remove the ones you don't want; keep the rest.</p>
    ${groups.map((g, gi) => `
      <table class="records-grid"><thead><tr><th>#</th><th>Name</th><th>Email</th><th></th></tr></thead><tbody>
        ${g.map((s, i) => `<tr><td>${i + 1}</td><td>${escAttr(s.name || "")}</td><td>${s.email ? escAttr(s.email) : '<span class="muted">(no email)</span>'}</td><td>
          <button type="button" class="secondary" data-remove-suspect="${gi}|${i}">Remove</button></td></tr>`).join("")}
      </tbody></table>${gi < groups.length - 1 ? '<hr style="margin:0.75rem 0;" />' : ""}`).join("")}
    <button type="button" id="suspects-done-${escAttr(listId)}" style="margin-top:0.5rem;">Done</button>`;

  container.querySelectorAll("[data-remove-suspect]").forEach((b) =>
    b.addEventListener("click", async () => {
      const [gi, i] = b.dataset.removeSuspect.split("|").map(Number);
      const s = groups[gi][i];
      b.disabled = true;
      await removeStudentFromMasterList(listId, s.name, s.email);
      const next = await findMasterListSuspects(listId);
      if (next.length) renderMasterListSuspects(listId, next, 0);
      else { container.innerHTML = ""; container.dataset.open = "false"; loadMasterLists(); }
    }));

  el(`suspects-done-${listId}`).addEventListener("click", () => {
    container.innerHTML = "";
    container.dataset.open = "false";
    loadMasterLists();
  });
}

// ---------- records (gradebook grid, one section at a time) ----------
async function openRecords() {
  show("view-records");
  return { done: loadRecords() };
}
el("view-records-btn").addEventListener("click", openRecords);

async function loadRecords() {
  const container = el("records-table");
  container.innerHTML = `<p class="muted">Loading...</p>`;

  const section = await loadSection(state.sectionId);
  el("records-view-title").textContent = section.sectionName;
  const roster = rosterEntries(section.roster);

  if (roster.length === 0) {
    container.innerHTML = `<p class="muted">No roster set for this section yet - go back and use "Set Roster" first.</p>`;
    return;
  }

  const assignSnap = await getDocs(query(collection(db, "assignments"), where("sectionId", "==", state.sectionId)));
  // Materials are read-only reference content with no submissions - never a
  // graded gradebook column, and they must not inflate the "missing" count.
  const assignments = assignSnap.docs.map((d) => ({ ...d.data(), id: d.id })).filter((a) => a.type !== "material");

  if (assignments.length === 0) {
    container.innerHTML = `<p class="muted">No assignments yet in this section.</p>`;
    return;
  }

  // Enrollments + every assignment's submissions in one parallel wave (was one
  // sequential round trip per assignment), same as renderActivityScores().
  const [enrollSnap, subSnaps] = await Promise.all([
    getDocs(ownerScopedQuery("enrollments", where("sectionId", "==", state.sectionId))),
    Promise.all(assignments.map((a) => getDocs(ownerScopedQuery("submissions", where("assignmentId", "==", a.id))))),
  ]);
  const enrollments = enrollSnap.docs.filter((d) => ownedByViewAs(d.data())).map((d) => d.data());

  const submissionsByAssignment = {};
  assignments.forEach((a, i) => {
    const byStudent = new Map();
    subSnaps[i].forEach((d) => { if (ownedByViewAs(d.data())) byStudent.set(d.data().studentUID, d.data()); });
    submissionsByAssignment[a.id] = byStudent;
  });

  // Group by component (Written Work / Performance Task) for the header,
  // in that order. Older assignments made before this field existed have
  // no component - they land in a fallback "Other" group instead of being
  // dropped.
  const COMPONENT_LABELS = { written: "Written Work", performance: "Performance Task" };
  const groups = ["written", "performance"]
    .map((key) => ({ key, label: COMPONENT_LABELS[key], assignments: assignments.filter((a) => a.component === key) }))
    .filter((g) => g.assignments.length > 0);
  const other = assignments.filter((a) => a.component !== "written" && a.component !== "performance");
  if (other.length > 0) groups.push({ key: "other", label: "Other", assignments: other });

  const orderedAssignments = groups.flatMap((g) => g.assignments);
  const examMax = section.manualExams || {};
  const groupHeaderCells = groups.map((g) => `<th colspan="${g.assignments.length}">${g.label}</th>`).join("")
    + `<th colspan="${MANUAL_EXAMS.length}">Exams (manual)</th>`;
  const titleHeaderCells = orderedAssignments.map((a) => `<th>${escAttr(a.title)}</th>`).join("")
    + MANUAL_EXAMS.map((ex) => `<th>${ex.label}${examMax[ex.key] != null ? `<br><span class="muted">${escAttr(examMax[ex.key])} pts</span>` : ""}</th>`).join("");

  // Exact string match misses students whose enrollment name is a
  // reordered/shortened version of the roster name (e.g. enrollment
  // "Hannah De Leon" vs roster "De Leon, Hannah May O.") - reuse the
  // same fuzzy word match already used for the Home dashboard search.
  // Resolved once here (not per-row) so unmatched enrollments/roster
  // names can be surfaced in the fix-names panel below, instead of the
  // match result being thrown away after each row renders.
  roster.forEach((r) => {
    r.enrollment = enrollments.find((en) =>
      matchesNameSearch(en.studentName, r.name) || matchesNameSearch(r.name, en.studentName)) || null;
  });
  const unmatchedEnrollments = enrollments.filter((en) => !roster.some((r) => r.enrollment === en));
  const unmatchedRosterNames = roster.filter((r) => !r.enrollment).map((r) => r.name);

  function renderStudentRow(r) {
    const name = r.name;
    const enrollment = r.enrollment;
    let missing = 0;
    const cells = orderedAssignments.map((a) => {
      if (!enrollment) { missing++; return `<td class="muted">Not joined</td>`; }
      const sub = submissionsByAssignment[a.id].get(enrollment.studentUID);
      if (!sub) { missing++; return `<td class="muted">No submission</td>`; }
      if (sub.status === "published") {
        const note = penaltyNote(a.totalPoints, sub.returnCount);
        return note
          ? `<td title="${note}">${escAttr(sub.finalGrade?.score ?? 0)}/${escAttr(a.totalPoints)}*</td>`
          : `<td>${escAttr(sub.finalGrade?.score ?? 0)}/${escAttr(a.totalPoints)}</td>`;
      }
      return `<td class="status-${escAttr(sub.status)}">${escAttr(sub.status)}</td>`;
    }).join("") + MANUAL_EXAMS.map((ex) => {
      const v = enrollment?.manualScores?.[ex.key];
      if (v == null) return `<td class="muted">—</td>`;
      return `<td>${escAttr(v)}${examMax[ex.key] != null ? `/${escAttr(examMax[ex.key])}` : ""}</td>`;
    }).join("");
    const missingCell = `<td><span class="status-${missing > 0 ? "returned" : "published"}">${missing}/${orderedAssignments.length}</span></td>`;
    return `<tr><td>${escAttr(name)}</td>${missingCell}${cells}</tr>`;
  }

  // Group rows by gender (matches the real Class Record's MALE/FEMALE
  // blocks) only when the roster actually has gender data - a roster
  // saved before gender tracking existed just renders flat, same as before.
  const genderGroups = ["Male", "Female"]
    .map((label) => ({ label, students: roster.filter((r) => r.gender === label) }))
    .filter((g) => g.students.length > 0);
  const ungendered = roster.filter((r) => r.gender !== "Male" && r.gender !== "Female");
  if (ungendered.length > 0) genderGroups.push({ label: "Other", students: ungendered });

  const bodyRows = genderGroups.length > 1
    ? genderGroups.map((g) => {
        const header = `<tr class="gender-group"><td colspan="${orderedAssignments.length + MANUAL_EXAMS.length + 2}">${g.label}</td></tr>`;
        return header + g.students.map(renderStudentRow).join("");
      }).join("")
    : roster.map(renderStudentRow).join("");

  // Students show as "Not joined" in the grid above when their enrollment
  // name fuzzy-matched nothing on the roster - their submissions are safe
  // (joined by studentUID, untouched by this), only the display match
  // failed. Let the teacher fix many at once instead of hunting each one
  // down in Enrolled Students.
  const unmatchedPanel = unmatchedEnrollments.length === 0 ? "" : `
    <div class="card">
      <p><strong>${unmatchedEnrollments.length} enrolled student${unmatchedEnrollments.length === 1 ? "" : "s"} not matching a roster name.</strong>
      Their submissions are safe - pick or type their roster name to fix the match.</p>
      <table class="records-grid">
        <thead><tr><th>Enrolled as</th><th>Gmail</th><th>Roster name</th><th></th></tr></thead>
        <tbody>
          ${unmatchedEnrollments.map((en, i) => `
            <tr>
              <td>${escAttr(displayStudentName(en.studentName))}</td>
              <td>${escAttr(en.studentEmail || "")}</td>
              <td>
                <select id="unmatched-select-${i}" style="width:auto; display:inline-block;">
                  <option value="">— pick roster name —</option>
                  ${unmatchedRosterNames.map((n) => `<option value="${escAttr(n)}">${escAttr(n)}</option>`).join("")}
                </select>
                <input id="unmatched-input-${i}" placeholder="or type name" style="width:auto; display:inline-block;" />
              </td>
              <td><button class="secondary" data-fix-unmatched="${i}" data-uid="${escAttr(en.studentUID)}">Fix</button></td>
            </tr>`).join("")}
        </tbody>
      </table>
    </div>`;

  container.innerHTML = unmatchedPanel + `
    <table class="records-grid">
      <thead>
        <tr><th colspan="2"></th>${groupHeaderCells}</tr>
        <tr><th>Student</th><th>Missing</th>${titleHeaderCells}</tr>
      </thead>
      <tbody>${bodyRows}</tbody>
    </table>`;

  container.querySelectorAll("[data-fix-unmatched]").forEach((b) =>
    b.addEventListener("click", async () => {
      const i = b.dataset.fixUnmatched;
      const select = el(`unmatched-select-${i}`);
      const input = el(`unmatched-input-${i}`);
      const name = (input.value.trim() || select.value).trim();
      if (!name) { alert("Pick or type a roster name first."); return; }
      await renameStudentEverywhere(b.dataset.uid, name);
      loadRecords();
    }));
}

// ---------- nav ----------
function show(viewId) {
  // Leaving the section with typed-but-unsaved exam scores: ask first, since
  // the matrix is rebuilt on return and the typed values would be lost.
  if (viewId !== "view-section" && unsavedManualScores > 0
      && !el("view-section").classList.contains("hidden")
      && document.querySelector(".scores-matrix input.dirty")
      && !confirm("You have exam scores that aren't saved yet. Leave without saving?")) return;
  navSeq++;
  // Elsewhere no assignment is open, so one still loading must not come back.
  if (viewId !== "view-assignment") state.assignmentId = null;
  // settings-panel is included so opening Settings/Student Lists/Overview
  // REPLACES the current view instead of stacking on top of it - every nav
  // destination is now a mutually-exclusive tab.
  ["view-overview", "view-subjects", "view-subject", "view-enrolled", "view-section", "view-assignment", "view-records", "view-master-lists", "view-code-gen", "view-quizzes", "settings-panel"].forEach((v) => {
    el(v).classList.toggle("hidden", v !== viewId);
  });
  // Highlight which sidebar tab we're on so the teacher always knows their
  // location. The subject/section/assignment/records/enrolled drilldowns all
  // live under "Home", so anything not Overview/Student Lists/Settings lights
  // up Home.
  const navFor = {
    "view-overview": "go-overview",
    "view-master-lists": "toggle-master-lists",
    "view-code-gen": "toggle-code-gen",
    "view-quizzes": "toggle-quizzes",
    "settings-panel": "toggle-settings",
  };
  const activeBtn = navFor[viewId] || "go-home";
  document.querySelectorAll(".sidebar-nav button").forEach((b) =>
    b.classList.toggle("active", b.id === activeBtn));
  // Survives a page refresh - restoreNavState() below replays whichever
  // view this was on init instead of always landing back on the subjects list.
  try {
    sessionStorage.setItem("teacherNavState", JSON.stringify({
      view: viewId,
      subjectId: state.subjectId,
      sectionId: state.sectionId,
      assignmentId: state.assignmentId,
      enrolledBackView,
    }));
  } catch {}
}

// A saved subject/section that was deleted or is no longer ours is normal; these are not.
const isDbFailure = (err) => ["resource-exhausted", "unavailable", "deadline-exceeded"].includes(err?.code)
  || /timed out/i.test(err?.message || "");

// Replays the saved view. Throws when it could not load, so the first load and
// Refresh both report it through showConnectionError.
async function restoreNavState() {
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem("teacherNavState") || "null"); } catch { saved = null; }
  // Loads that run on after their view opens, or that show their own message.
  const loads = [];
  const track = (opened) => {
    if (opened?.done) loads.push(Promise.resolve(opened.done).catch((err) => err));
  };
  try {
    await replayView(saved, track);
  } catch (err) {
    if (isDbFailure(err)) throw err;
    show("view-subjects");
    await loadSubjects();
    return;
  }
  const failed = (await Promise.all(loads)).find((result) => result instanceof Error);
  if (failed) throw failed;
}

async function replayView(saved, track) {
  if (saved && saved.view === "view-master-lists") {
    track(await openMasterLists());
    return;
  }
  if (saved && saved.view === "view-quizzes") {
    track(await openQuizzes());
    return;
  }
  if (!saved || saved.view === "view-subjects" || !saved.subjectId) {
    show("view-subjects");
    await loadSubjects();
    return;
  }
  const subjectOpened = await openSubject(saved.subjectId);
  if (subjectOpened.stale) return;
  track(subjectOpened);
  if (saved.view === "view-subject") return;

  if (saved.view === "view-enrolled" && saved.enrolledBackView === "view-subject") {
    await openEnrolled();
    return;
  }

  if (!saved.sectionId) return; // already showing view-subject from openSubject above
  const sectionOpened = await openSection(saved.sectionId);
  if (sectionOpened.stale) return;
  track(sectionOpened);
  if (saved.view === "view-section") return;
  if (saved.view === "view-records") { track(await openRecords()); return; }
  if (saved.view === "view-enrolled") { await openEnrolled(saved.sectionId); return; }
  if (saved.view === "view-assignment" && saved.assignmentId) track(await openAssignment(saved.assignmentId));
}
el("go-home").addEventListener("click", () => {
  show("view-subjects");
  // Before sign-in resolves there is nothing to query; the first load fills Home.
  if (currentUser) loadSubjects().catch(showConnectionError);
});

// In-app refresh: no real-time listeners in this app (see CLAUDE.md), so lists
// go stale after a student submits/joins. Bust the short read cache and replay
// whatever view is currently open (restoreNavState reads the saved nav state),
// so the teacher gets fresh data without a full page reload and stays put.
el("refresh-data").addEventListener("click", async () => {
  if (!currentUser) return; // still signing in: the first load is on its way
  const btn = el("refresh-data");
  btn.disabled = true;
  btn.classList.add("spinning");
  try {
    invalidateReadCache();
    await refreshNotifications();
    await restoreNavState();
    document.getElementById("conn-error")?.remove();
  } catch (err) {
    showConnectionError(err);
  } finally {
    btn.disabled = false;
    btn.classList.remove("spinning");
  }
});
el("toggle-settings").addEventListener("click", () => show("settings-panel"));
el("toggle-code-gen").addEventListener("click", () => show("view-code-gen"));
el("toggle-quizzes").addEventListener("click", () => openQuizzes());

// Mobile sidebar drawer: the topbar hamburger opens it, the scrim or any
// nav tap closes it. On desktop the sidebar is always shown, so these are
// no-ops there (the toggle button and scrim are display:none above 640px).
el("sidebar-toggle").addEventListener("click", () => document.body.classList.toggle("sidebar-open"));
el("sidebar-scrim").addEventListener("click", () => document.body.classList.remove("sidebar-open"));
document.querySelector(".sidebar-nav").addEventListener("click", (e) => {
  if (e.target.closest("button")) document.body.classList.remove("sidebar-open");
});
el("back-to-subjects").addEventListener("click", () => { show("view-subjects"); loadSubjects(); });
el("back-to-subject").addEventListener("click", () => show("view-subject"));
el("back-to-section").addEventListener("click", () => show("view-section"));
el("back-to-section-from-records").addEventListener("click", () => show("view-section"));
el("sign-out").addEventListener("click", signOutUser);
wireOpenInChromeButtons(el("assignment-context"));

// ---------- settings (Gemini key + EmailJS config, kept in localStorage only) ----------
el("settings-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (GEMINI_KEY_NEEDED) {
    setGroqKey(el("groq-key").value);
    setGeminiKey(el("gemini-key").value);
  }
  saveEmailConfig({
    serviceId: el("emailjs-service-id").value,
    templateId: el("emailjs-template-id").value,
    publicKey: el("emailjs-public-key").value,
  });
  el("settings-message").textContent = "Saved (kept in this browser only).";
});

// ---------- Error inbox (super admins only; js/error-report.js writes it) ----------
// Read only when the card is opened: no listener, nothing on page load.
let shownErrorRefs = [];

async function loadErrorInbox() {
  const list = el("error-inbox-list");
  const clear = el("error-inbox-clear");
  clear.classList.add("hidden");
  list.innerHTML = '<p class="muted">Loading...</p>';
  try {
    const snap = await getDocs(query(collection(db, "clientErrors"), orderBy("createdAt", "desc"), limit(50)));
    shownErrorRefs = snap.docs.map((d) => d.ref);
    clear.classList.toggle("hidden", snap.empty);
    // Any signed-in user can write these docs, so every value is escaped.
    list.innerHTML = snap.docs.map((d) => {
      const r = d.data();
      const where_ = r.source ? `<div class="muted">${escAttr(r.source)}${r.line ? `:${escAttr(r.line)}` : ""}</div>` : "";
      return `<div class="error-row" style="border-top:1px solid var(--border); padding:0.6rem 0; overflow-wrap:anywhere;">
        <div class="muted">${escAttr(r.createdAt?.toDate().toLocaleString() || "")} · ${escAttr(r.role || "unknown")} · ${escAttr(r.page || "")} · v${escAttr(r.appVersion || "?")}</div>
        <div><strong>${escAttr(r.message)}</strong></div>
        <div class="muted">${escAttr(r.email)}</div>
        ${where_}
        ${r.stack ? `<details><summary class="muted" style="cursor:pointer;">Stack</summary><pre style="white-space:pre-wrap; font-size:0.75rem;">${escAttr(r.stack)}</pre></details>` : ""}
      </div>`;
    }).join("") || '<p class="muted">No errors reported.</p>';
  } catch (err) {
    list.innerHTML = `<p class="muted">${escAttr(friendlyError(err))}</p>`;
  }
}

el("error-inbox").addEventListener("toggle", () => { if (el("error-inbox").open) loadErrorInbox(); });
el("error-inbox-clear").addEventListener("click", async () => {
  if (!confirm(`Delete the ${shownErrorRefs.length} error report(s) shown?`)) return;
  try {
    const batch = writeBatch(db);
    shownErrorRefs.forEach((ref) => batch.delete(ref));
    await batch.commit();
    await loadErrorInbox();
  } catch (err) {
    toast(friendlyError(err));
  }
});

// ---------- Code Examples generator (teacher tool, uses own Gemini key) ----------
el("codegen-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = el("codegen-generate");
  const msg = el("codegen-message");
  const result = el("codegen-result");
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Generating...";
  msg.textContent = "";
  try {
    const code = await generateCodeExample({
      topic: el("codegen-topic").value,
      language: el("codegen-language").value.trim() || "Java",
      style: el("codegen-style").value,
    });
    const out = el("codegen-output");
    out.textContent = code;
    out.removeAttribute("data-highlighted"); // let hljs re-run on regenerate
    out.className = "language-" + (el("codegen-language").value.trim().toLowerCase() || "java");
    result.classList.remove("hidden");
    highlightWithin(result);
  } catch (err) {
    msg.textContent = err.message;
    result.classList.add("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
});

el("codegen-copy").addEventListener("click", async () => {
  const code = el("codegen-output").textContent;
  try {
    await navigator.clipboard.writeText(code);
    el("codegen-copy").textContent = "Copied!";
    setTimeout(() => { el("codegen-copy").textContent = "Copy code"; }, 1500);
  } catch {
    el("codegen-message").textContent = "Couldn't copy automatically - select the code and copy manually.";
  }
});

// ---------- admin: teacher accounts (super admin only, see firestore.rules) ----------
// One shared read of `teachers` for the access list and the view-as picker
// (both are rendered on boot). Reset after any grant/revoke.
let teachersSnapPromise = null;
function getTeachersSnap() {
  if (!teachersSnapPromise) {
    teachersSnapPromise = getDocs(collection(db, "teachers"));
    teachersSnapPromise.catch(() => { teachersSnapPromise = null; }); // never cache a failed read
  }
  return teachersSnapPromise;
}
async function loadTeachers() {
  const snap = await getTeachersSnap();
  const rows = snap.docs.map((d) => d.data()).sort((a, b) => a.email.localeCompare(b.email));
  const container = el("teachers-list");
  container.innerHTML = rows.length
    ? `<table class="records-grid"><thead><tr><th>Email</th><th></th></tr></thead><tbody>
        ${rows.map((t) => `<tr><td>${escAttr(t.email)}</td><td>
          <button class="danger icon" data-remove-teacher="${escAttr(t.email)}" title="Remove" aria-label="Remove teacher access">×</button>
        </td></tr>`).join("")}
      </tbody></table>`
    : '<p class="muted">No other teachers added yet.</p>';

  container.querySelectorAll("[data-remove-teacher]").forEach((b) =>
    b.addEventListener("click", async () => {
      const email = b.dataset.removeTeacher;
      const ok = confirm(`Remove ${email}'s teacher access? Their existing classes stay intact, just no longer editable by them.`);
      if (!ok) return;
      b.disabled = true;
      await deleteDoc(doc(db, "teachers", email));
      toast("Access removed.");
      teachersSnapPromise = null;
      loadTeachers();
      renderViewAsPicker();
    }));
}

el("add-teacher-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = el("add-teacher-email").value.trim().toLowerCase();
  if (!email) return;
  await setDoc(doc(db, "teachers", email), {
    email,
    addedAt: Date.now(),
    addedBy: currentUser.email,
  });
  toast("Access granted.");
  e.target.reset();
  teachersSnapPromise = null;
  loadTeachers();
  renderViewAsPicker();
});

// ---------- admin: "view as" picker (super admin only) ----------
async function renderViewAsPicker() {
  const picker = el("view-as-picker");
  const snap = await getTeachersSnap();
  // "My Classes" is the signed-in admin's OWN email (not a hardcoded one) so
  // the picker resolves correctly for whichever super admin is signed in.
  const self = currentUser.email;
  const emails = snap.docs.map((d) => d.data().email).filter((e) => e !== self).sort();
  picker.innerHTML =
    `<option value="${escAttr(self)}">My Classes</option>` +
    emails.map((email) => `<option value="${escAttr(email)}">View as: ${escAttr(email)}</option>`).join("");
  picker.value = state.viewAsEmail;
  picker.classList.remove("hidden");
}

// Switch which teacher the admin is acting as, then land on their classes.
// Shared by the "view as" picker and the Overview's per-teacher Open button
// so both stay in sync (the picker's value is updated too).
function switchToTeacher(email) {
  state.viewAsEmail = email;
  const picker = el("view-as-picker");
  if (picker) picker.value = email;
  show("view-subjects");
  loadSubjects();
  refreshNotifications();
}

el("view-as-picker").addEventListener("change", (e) => switchToTeacher(e.target.value));

// ---------- admin: system overview (super admin only) ----------
// Every teacher + every student across the whole site, on one page. Reads
// each collection ONCE, unfiltered (firestore.rules lets the super admin do
// this - isSuperAdmin() short-circuits every list/read rule), and groups in
// memory - same fetch-once-compute-in-memory shape as
// getEnrollmentNotRespondingOverview(), never a query per teacher. Opt-in
// (runs only when Overview is opened) and cached for the session so
// re-opening doesn't re-scan the whole deployment - Refresh forces a re-read.
let overviewCache = null; // { teacherRows, studentRows }

function ownerOf(data) {
  // Pre-multi-tenant docs have no ownerEmail - they belong to the super admin
  // (mirrors firestore.rules' isLegacyUnowned).
  return data.ownerEmail || ADMIN_EMAIL;
}

async function buildOverviewData() {
  const [teachersSnap, subjSnap, sectSnap, enrollSnap, subSnap] = await Promise.all([
    getDocs(collection(db, "teachers")),
    getDocs(collection(db, "subjects")),
    getDocs(collection(db, "sections")),
    getDocs(collection(db, "enrollments")),
    getDocs(collection(db, "submissions")),
  ]);

  const sectionMap = new Map(); // sectionId -> { name, subjectId }
  sectSnap.docs.forEach((d) => sectionMap.set(d.id, { name: d.data().sectionName || "", subjectId: d.data().subjectId }));
  const subjectMap = new Map(); // subjectId -> name
  subjSnap.docs.forEach((d) => subjectMap.set(d.id, d.data().name || ""));

  // Per-teacher tallies, keyed by owner email. Union of the teachers
  // allowlist + the super admin + any owner actually seen in the data.
  const owners = new Map(); // email -> { subjects, sections, students:Set, pending }
  const ensure = (email) => {
    if (!owners.has(email)) owners.set(email, { subjects: 0, sections: 0, students: new Set(), pending: 0 });
    return owners.get(email);
  };
  ensure(ADMIN_EMAIL);        // primary admin / legacy-doc owner
  ensure(currentUser.email);  // the signed-in admin (may be a second super admin)
  teachersSnap.docs.forEach((d) => ensure(d.data().email));
  subjSnap.docs.forEach((d) => ensure(ownerOf(d.data())).subjects++);
  sectSnap.docs.forEach((d) => ensure(ownerOf(d.data())).sections++);
  subSnap.docs.forEach((d) => { if (d.data().status === "pending") ensure(ownerOf(d.data())).pending++; });

  const studentRows = [];
  enrollSnap.docs.forEach((d) => {
    const e = d.data();
    const owner = ownerOf(e);
    ensure(owner).students.add(e.studentUID);
    const sect = sectionMap.get(e.sectionId);
    studentRows.push({
      name: e.studentName || "",
      email: e.studentEmail || "",
      teacher: owner,
      section: sect ? sect.name : "",
      subject: sect ? (subjectMap.get(sect.subjectId) || "") : "",
      uid: e.studentUID || "",
    });
  });

  const teacherRows = [...owners.entries()]
    .map(([email, t]) => ({ email, subjects: t.subjects, sections: t.sections, students: t.students.size, pending: t.pending }))
    // Admin ("My Classes") first, then teachers alphabetically.
    .sort((a, b) => (a.email === ADMIN_EMAIL ? -1 : b.email === ADMIN_EMAIL ? 1 : a.email.localeCompare(b.email)));

  studentRows.sort((a, b) => displayStudentName(a.name).localeCompare(displayStudentName(b.name)));
  return { teacherRows, studentRows };
}

function renderOverviewTeachers(teacherRows) {
  el("overview-teachers").innerHTML = teacherRows.map((t) => {
    const label = t.email === currentUser.email ? "My Classes (you)" : t.email;
    return `<div class="overview-teacher-card">
      <div class="overview-teacher-head">
        <strong>${escAttr(label)}</strong>
        <button class="secondary" data-open-teacher="${escAttr(t.email)}">Open</button>
      </div>
      <div class="overview-stats">
        <span><b>${t.subjects}</b> subjects</span>
        <span><b>${t.sections}</b> sections</span>
        <span><b>${t.students}</b> students</span>
        <span>${t.pending ? `<span class="status-pending">${t.pending} pending</span>` : '<span class="muted">0 pending</span>'}</span>
      </div>
    </div>`;
  }).join("");

  el("overview-teachers").querySelectorAll("[data-open-teacher]").forEach((b) =>
    b.addEventListener("click", () => switchToTeacher(b.dataset.openTeacher)));
}

function renderOverviewStudents(studentRows) {
  const q = el("overview-student-search").value.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const rows = words.length
    ? studentRows.filter((r) => {
        const hay = `${r.name} ${r.email} ${r.teacher} ${r.section} ${r.subject}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
    : studentRows;

  el("overview-students-count").textContent =
    `${rows.length} student${rows.length === 1 ? "" : "s"}${words.length ? ` (of ${studentRows.length})` : ""}`;

  el("overview-students").innerHTML = rows.length
    ? `<table class="records-grid"><thead><tr><th>#</th><th>Name</th><th>Gmail</th><th>Teacher</th><th>Class</th><th></th></tr></thead><tbody>
        ${rows.map((r, i) => `<tr>
          <td>${i + 1}</td>
          <td>${escAttr(displayStudentName(r.name))}</td>
          <td>${escAttr(r.email || "")}</td>
          <td>${r.teacher === currentUser.email ? "You" : escAttr(r.teacher)}</td>
          <td>${escAttr(r.section)}${r.subject ? ` <span class="muted">(${escAttr(r.subject)})</span>` : ""}</td>
          <td><button class="secondary" data-view-as="${r.uid}" data-vemail="${escAttr(r.email || "")}" data-vname="${escAttr(r.name || "")}" title="Open this student's page (read-only)">View as</button></td>
        </tr>`).join("")}
      </tbody></table>`
    : '<p class="muted">No students match that search.</p>';

  el("overview-students").querySelectorAll("[data-view-as]").forEach((b) =>
    b.addEventListener("click", () => {
      const url = `student.html?asStudentUID=${encodeURIComponent(b.dataset.viewAs)}` +
        `&asStudentEmail=${encodeURIComponent(b.dataset.vemail)}` +
        `&asStudentName=${encodeURIComponent(b.dataset.vname)}`;
      location.href = url; // same window - stays inside the PWA (see above)
    }));
}

async function openOverview(force) {
  show("view-overview");
  if (force || !overviewCache) {
    el("overview-teachers").innerHTML = '<p class="muted">Loading&hellip;</p>';
    el("overview-students").innerHTML = "";
    el("overview-students-count").textContent = "";
    try {
      overviewCache = await buildOverviewData();
    } catch (err) {
      el("overview-teachers").innerHTML = '<p class="muted">Could not load the overview. Please try Refresh.</p>';
      console.error("Overview load failed:", err);
      return;
    }
  }
  renderOverviewTeachers(overviewCache.teacherRows);
  renderOverviewStudents(overviewCache.studentRows);
}

el("go-overview").addEventListener("click", () => openOverview(false));
el("overview-refresh").addEventListener("click", () => openOverview(true));
el("back-from-overview").addEventListener("click", () => { show("view-subjects"); loadSubjects(); });
el("overview-student-search").addEventListener("input", () => {
  if (overviewCache) renderOverviewStudents(overviewCache.studentRows);
});

// ---------- init ----------
// Turn a failed initial load (most importantly a Firestore free-tier quota
// hit, code "resource-exhausted") into a plain message instead of a silent
// blank dashboard that reads as broken/lost data. The data is untouched - the
// read just couldn't complete right now.
function showConnectionError(err) {
  const code = err && err.code;
  const friendly = code === "resource-exhausted"
    ? "The system is very busy right now. Please try again in a few minutes — your data is safe."
    : code === "unavailable"
    ? "Can't reach the server. Check your internet connection, then refresh this page."
    : "Something went wrong loading your dashboard. Please refresh this page and try again.";
  let banner = document.getElementById("conn-error");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "conn-error";
    banner.className = "card";
    banner.style.cssText = "background:#fee2e2; border-color:#b91c1c; color:#7f1d1d; white-space:pre-wrap;";
    const host = document.querySelector("main") || document.body;
    host.insertBefore(banner, host.firstChild);
  }
  banner.textContent = friendly + debugSuffix(err);
  console.error("Initial load failed:", err);
  // js/error-report.js records it in the Error inbox.
  window.dispatchEvent(new CustomEvent("lms:load-error", { detail: err }));
}

// Add ?debug=1 to the dashboard URL to read the raw Firestore error (code +
// message) right on the page - lets a phone with no dev-tools console still
// surface the real reason a load failed. Off by default so real teachers never
// see raw error text.
const DEBUG_MODE = new URLSearchParams(location.search).has("debug");
function debugSuffix(err) {
  if (!DEBUG_MODE || !err) return "";
  return `\n\n[debug] ${err.code || err.name || "error"}: ${err.message || err}`;
}

// Surface an otherwise-swallowed error (e.g. the notification bell rollups,
// which are best-effort and never crash the page) as an on-screen banner, but
// ONLY under ?debug=1. This is the phone-friendly way to capture which query
// is actually being denied for a granted teacher.
function showDebugBanner(err) {
  if (!DEBUG_MODE || !err) return;
  let banner = document.getElementById("debug-error");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "debug-error";
    banner.className = "card";
    banner.style.cssText = "background:#fef9c3; border-color:#a16207; color:#713f12; white-space:pre-wrap;";
    const host = document.querySelector("main") || document.body;
    host.insertBefore(banner, host.firstChild);
  }
  banner.textContent = `[debug] a background query failed (badges only):${debugSuffix(err)}`;
}

guardPage("teacher").then(async (user) => {
  if (!user) return;
  currentUser = user;
  setScreenshotBlock(false); // Android app: undo the student page's block
  state.viewAsEmail = user.email;
  // Header account: Google profile photo when available, else a circle with
  // the email initial; real display name beside it; full email on hover.
  const em = el("teacher-email");
  if (isHttpUrl(user.photoURL)) {
    em.innerHTML = `<img src="${escAttr(user.photoURL)}" alt="" referrerpolicy="no-referrer" />`;
    em.classList.add("has-photo");
  } else {
    em.textContent = (user.email[0] || "?").toUpperCase();
  }
  em.title = user.email;
  el("account-name").textContent = user.displayName || user.email;
  const isAdmin = isSuperAdmin(user.email);
  // Small role pill next to the account circle - same page serves both
  // regular teachers and the super admin, so it's otherwise not obvious
  // at a glance which one a given signed-in session is.
  const roleBadge = el("role-badge");
  roleBadge.textContent = isAdmin ? "Admin" : "Teacher";
  roleBadge.className = isAdmin ? "status-returned" : "status-published";
  // The Gemini key box is shown whenever a feature needs it (the hidden AI
  // rubric-check OR the Code Examples generator).
  if (GEMINI_KEY_NEEDED) {
    el("groq-key").value = getGroqKey();
    el("gemini-key").value = getGeminiKey();
    el("gemini-settings-section").classList.remove("hidden");
  }
  if (!CODE_GEN_ENABLED) el("toggle-code-gen").classList.add("hidden");
  if (!AI_CHECK_ENABLED) {
    const aiOption = el("submission-filter").querySelector('option[value="ai-drafted"]');
    if (aiOption) aiOption.hidden = true;
  }
  const emailConfig = getEmailConfig();
  el("emailjs-service-id").value = emailConfig.serviceId;
  el("emailjs-template-id").value = emailConfig.templateId;
  el("emailjs-public-key").value = emailConfig.publicKey;
  if (isAdmin) {
    el("admin-teachers-section").classList.remove("hidden");
    el("go-overview").classList.remove("hidden");
    el("error-inbox").classList.remove("hidden");
    // "Apply to ALL teachers" checkbox stays hidden: the admin's own current
    // term is school-wide by default now (getAdminTermSetting).
    loadTeachers();
    renderViewAsPicker();
  }
  try {
    // Bell (7 queries) fills in on its own; the Home grid must not wait for it.
    refreshNotifications()
      .then(() => showDebugBanner(lastNotifications.errorDetail)) // ?debug=1 only: reveal a swallowed bell-query error on-screen
      .catch((err) => console.error("notification refresh failed (bell only):", err));
    await restoreNavState();
  } catch (err) {
    showConnectionError(err);
  }
});
