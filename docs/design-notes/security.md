# Security

Deliberate design decisions and known limits. Moved out of `CLAUDE.md` so they load only
when needed. Read before editing this area; add new notes for this area here.

## What `firestore.rules` enforces (the real access control)

- **Verified email:** every role needs one (`isSignedIn()`), and all sign-in routes give one.
- **Owner isolation:** every teacher sees only their own subjects/sections/assignments/
  submissions/enrollments; the super admins see all. LIST rules keep the direct
  `resource.data.ownerEmail == request.auth.token.email` form (the query analyzer needs it).
- **Submission create:** `ownerEmail` must be the assignment's real owner (legacy assignments
  without one default to the super admin); only the field list the two client create paths write;
  `link` < 2000 chars; `photoPages` a list of at most 15; no grading fields; status `pending`.
  One doc per student per assignment (id `assignmentId_uid`) — with a TEMPORARY exception for
  stale pages (see `access-enrollment-deletes.md`).
- **Enrollment create:** id `sectionId_uid`, real section owner, status `pending` unless the
  teacher invited that exact email (`invites/{sectionId}_{email}` exists). Students cannot
  self-approve and cannot stamp another teacher's email.
- **Invite create:** a teacher invites only into a section they own; the id must be exactly
  `{sectionId}_{studentEmail}` from the data, with no `_` in the section id (enrollment create looks
  the invite up by id alone). Super admins are not restricted. Invites already saved are not
  re-checked.
- **Record ids:** the real document id always wins over stored data (pages build records as
  `{ ...d.data(), id: d.id }`; test `tests/unit/document-id.test.js`), and the enrollment and
  quiz-attempt create rules refuse an `id` field.
- **Student updates** are field-limited (`hasOnly`) with simple type/size checks.
- Lookups per request stay small (`get`/`exists` well under the 10-per-request cap).

## Class lists and quiz questions

- `classPrivate/{sectionId}` (`ownerEmail`, `joinCode`, `roster`): the section's owner and super
  admins only. `joinCodes/{code}.names` feeds the student's name picker.
- `quizItems/{assignmentId}` (`ownerEmail`, `questions`): owner, super admin, or a student whose
  quiz attempt exists.
- Rules refuse adding or changing `roster`/`joinCode` on sections and `quiz.questions` on
  assignments; records not moved yet still work until `tools/lms-agent/move-private-data.mjs` runs.
- Section and assignment titles and instructions are readable by signed-in users by design.

## What the pages and the hosts guarantee

- Typed values and stored numbers are escaped before they go into HTML, and only `http(s)` links are
  clickable (guard test: `tests/unit/html-escaping.test.js`).
- Internal files are kept off both hosted copies by `.vercelignore` and `_config.yml`. A new public
  folder must be added to the public list in `tests/unit/public-files.test.js`.

## Headers (`vercel.json`)

`X-Content-Type-Options`, `Referrer-Policy`, `Strict-Transport-Security`, `X-Frame-Options:
SAMEORIGIN`, `Permissions-Policy`, and **`Content-Security-Policy-Report-Only`** built from the
hosts the HTML/JS actually reference (gstatic/Firebase, Google sign-in, jsDelivr, cdnjs, SheetJS,
Fonts, Wandbox, Groq/Gemini, EmailJS, Drive/Docs/YouTube/CodePen embeds). It is **report-only**
on purpose: watch the browser console on real pages, add any missing host, and only then switch
the key to `Content-Security-Policy`. Do not enforce before that. `version.json` is `no-store`.

## Console checklist (also applies to the graduate tracer)

- **Firebase App Check** (reCAPTCHA v3, free on Spark): register the web app, monitor, and
  enforce only after stale pages are gone.
- **Google Cloud Console → Credentials:** restrict the Web API key to the site's HTTP referrers
  and to the APIs the app needs.
- **Firebase Auth:** authorized domains = real domains only (and the OAuth client's authorized
  JavaScript origins likewise).
- **Rules:** deny by default, validate owner and field lists on every create, never trust
  client-side role checks, keep the rules tests green (`npm run test:rules`).
- **Backups:** Spark has no scheduled backup — run a manual Firestore export monthly.
- **Secrets:** none in the repo; the Gemini/Groq key stays in the teacher's browser only.

## Error inbox (`js/error-report.js`, `clientErrors`)

- All three pages report `window.onerror` / `unhandledrejection` to `clientErrors`. Only signed-in
  users write (errors before sign-in are lost); at most 5 per page load, no repeat of the same
  message+source per tab; script-noise and browser-extension errors are skipped. It never shows
  anything and swallows failed writes.
- Failed dashboard loads are caught errors, so these dispatch `lms:load-error` and the reporter
  records `Dashboard load failed [code]: message`:
  - first load of the student or teacher dashboard, and its "Try again";
  - the header Refresh button, including the teacher view it reopens (subjects, sections,
    assignments, submissions, records, enrolled, student lists, quizzes);
  - the teacher's Home button;
  - "Could not load your account" (`guardPage`, js/auth.js).
  A saved subject or section that was deleted falls back to the subject list and is not recorded.
  The notification bell and count badges are best-effort and not recorded.
- **Not covered:** failed submits, saves, deletes, joins and other in-page actions that show their
  own message; other navigation (opening a view by clicking it) and the sign-in page. Only errors
  that nothing catches are recorded there, as ordinary page errors.
  Each is first kept in `localStorage` (`lms.loadErrors`, max 5, 7 days, uid only, email addresses
  blanked), removed once the write succeeds, and resent on a later dashboard load or when back online,
  only while the same uid is signed in (shared phones). Late ones say when they happened. Same
  5-per-page cap and per-tab dedupe. Two tabs, or a tab closed mid-send, can record one twice.
- Query strings and hashes are cut from `source`/`stack` URLs (sign-in links, join codes). Message
  text is stored as thrown, so it can contain whatever the code put in it.
- Only super admins can read or delete (rules). The card is in teacher.html Settings, reads the
  newest 50 only when opened, and "Clear shown" deletes them. Regular teachers see nothing.
- No rate limit in the rules: a signed-in account can spam the collection and use up Spark writes.
- `appVersion` is `version.json` as fetched at page load.
- `firestore.rules` must be deployed before the client goes live, or reports are silently dropped.

## Local admin key (agent scripts)

`tools/lms-agent/` uses a Firebase service-account key that **bypasses `firestore.rules`**. The
teacher creates it in the Firebase Console, stores it outside every repo, and points env
`LMS_ADMIN_KEY` at it; `.gitignore` blocks `*serviceAccount*.json` and `*service-account*.json`.
Scripts lock to env `LMS_OWNER_EMAIL` in code (`assertOwned`, `ownerEmail` query filters). Never
print or commit the key; revoke it in the Console if it leaks. See `agents.md`.

## Deploy order

Push the client first, **then** `firebase deploy --only firestore:rules`. A rules change is not
live until deployed.
