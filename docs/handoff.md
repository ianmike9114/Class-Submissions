# Handoff: Class Submissions LMS

Read this first when you come back. Keep it short. Replace "Next" each session instead of piling up old lists.

## 2026-12-29: monitoring (branch `feature/site-monitor`, not pushed)
Asked for by the principal: the database sometimes errors. Built: a 15-minute uptime check with one
GitHub issue per outage, and failed dashboard loads in the Error inbox. See
`docs/design-notes/monitoring.md`.

Decisions: free only (GitHub Actions, no new service or secret); no `firestore.rules` change; no
sign-in to production; alerts by GitHub issue and its email.

Release steps (each needs ian's OK): push the branch, open a PR, wait for the 4 green checks, merge
(Vercel deploys). Then Actions, "Uptime check", Run workflow with `test_alert` ticked, and confirm
the email arrives (GitHub Settings, Notifications).

## Current job: Roadmap Phase A (safety net)
Source: `LMS_REVIEW.md` Phase A. Planned 2026-12-19 (Opus); build on Sonnet 5.5.

### Goal
1. **Weekly grade backup:** a read-only admin script copies every teacher's scores and class data to
   Google Drive each week, so Firestore is no longer the only copy.
2. **Error inbox:** errors that students and teachers hit in the browser are saved to a small
   `clientErrors` collection that only super admins can read, shown in teacher.html Settings.

Done = both work on the emulator with tests passing, design notes updated, one PR to `main` for ian's OK.
Nothing deployed or merged without ian.

### Approved decisions (ian, 2026-12-19)
- Backup goes to Google Drive through the local Drive folder: default `G:\My Drive\LMS Backups\`
  (override with env `LMS_BACKUP_DIR`). Drive for desktop syncs it; no rclone needed.
- Backup covers **all teachers** (super admin run). This is a deliberate, documented exception to
  `tools/lms-agent/admin.mjs`'s owner lock, allowed ONLY because the script is read-only.
- Error inbox is visible to **super admins only** (`isSuperAdmin()` in rules, `SUPER_ADMINS` in
  `js/firebase-config.js`). Regular teachers see nothing new.
- Zero cost: no Storage, no Functions. The scheduled run is Windows Task Scheduler on ian's PC
  (runs at next start-up if the PC was off), registered by a script ian runs himself.

### Tickets
| ID | Agent | Status | Depends on |
|---|---|---|---|
| T1 | engineer | done | - |
| T2 | engineer | done | - |
| T3 | engineer | done | T2 (for emulator test of the viewer; code can be written in parallel) |
| T4 | qa-tester | done | T1, T2, T3 |

T1 and T2 touch different files and can run at the same time. T3 touches html/js files only.

#### T1: Read-only backup script
- Files: new `tools/lms-agent/backup.mjs`, new `tools/lms-agent/backup-schedule.ps1`,
  `tests/agent/agent.test.js` (add cases), `tools/lms-agent/README.md`, `package.json` (add
  `"backup": "node tools/lms-agent/backup.mjs"`), `docs/design-notes/agents.md` (new "Backup" note).
- Do:
  1. Reuse `db` from `admin.mjs` but do NOT call `assertOwned()`; add a header comment explaining the
     read-only all-teachers exception. The script must never call `set/update/delete/add/batch/
     runTransaction` or import `FieldValue`.
  2. Read with field masks. `submissions`: `.select("assignmentId","studentUID","studentName",
     "ownerEmail","status","finalGrade","returnCount","submittedAt","publishedAt","quizSubmittedAt","link")`
     — never `photoPages`, `photoData`, `code`, `codeOutput`, `quizLog`, `aiDraft` (CLAUDE.md hard rule:
     submissions carry base64 photos). Read full docs of `teachers`, `subjects`, `sections`,
     `assignments`, `enrollments`, `quizKeys`, `masterLists`, `settings` (strip any API-key-like field
     names such as `geminiApiKey`/`groqApiKey` if present).
  3. Write to `<LMS_BACKUP_DIR>/<YYYY-MM-DD>/`: `grades.csv` (teacher email, subject, section,
     assignment title, student name, score, total points, status, published date; UTF-8 with BOM so
     Excel opens it), and `data.json` (every collection above, keyed by doc id) for restore.
  4. Keep the newest 12 dated folders; delete older ones ONLY inside `LMS_BACKUP_DIR` and only folders
     whose name matches `YYYY-MM-DD`.
  5. Print a summary (doc counts per collection, reads used, output path). `--dry-run` prints counts
     without writing files. Exit non-zero on any error so Task Scheduler shows failure.
  6. `backup-schedule.ps1`: registers a weekly task (Sunday 8 PM, "run as soon as possible after a
     missed start") running `npm run backup` from the repo with the user env vars. ian runs it himself;
     the script only prints what it will register and asks for Y before registering.
- Done when:
  - Agent tests on the emulator (`npm run test:agent`) seed 2 teachers' data incl. a submission with
    `photoPages`, run backup into a temp dir, and assert: both teachers present in `grades.csv`,
    `photoPages` absent from `data.json`, no Firestore doc changed, pruning keeps 12 folders and ignores
    non-date folders.
  - `--dry-run` writes nothing.

#### T2: `clientErrors` rules
- Files: `firestore.rules`, `tests/rules/firestore.rules.test.js`.
- Do: add `match /clientErrors/{id}`:
  - `create`: signed in; `keys().hasOnly(['message','stack','page','source','line','col','uid','email',
    'role','userAgent','appVersion','createdAt'])`; `uid == request.auth.uid`;
    `email == request.auth.token.email`; `createdAt == request.time`; `message` string ≤ 500 chars;
    `stack` string ≤ 2000 (optional); `page`/`source` strings ≤ 300; `userAgent` ≤ 300.
  - `read`, `delete`: `isSuperAdmin()` only. `update`: never.
- Done when: rules tests (`npm run test:rules`) cover: student can create a valid doc; create with
  another uid, extra field, long message, or client-set time is denied; student/granted teacher cannot
  read or delete; super admin can read and delete; nobody can update. All existing rules tests pass.
- Note for ian: needs `firebase deploy --only firestore:rules` BEFORE the T3 code goes live.

#### T3: Error reporter + Settings inbox
- Files: new `js/error-report.js`, new `tests/unit/error-report.test.js`, `index.html`,
  `student.html`, `teacher.html`, `js/teacher.js`, `css/style.css` (only if needed; follow
  `DESIGN_SYSTEM.md`), `docs/design-notes/security.md` (new "Error inbox" note), `sw.js` if it lists
  cached files.
- Do:
  1. `js/error-report.js` exports `initErrorReport({ page, role })`: listens to `window.onerror` and
     `unhandledrejection`; ignores noise (`"Script error."` with no source, `ResizeObserver loop`,
     `chrome-extension://`/`moz-extension://` sources); trims fields to the rule limits; max 5 reports
     per page load and no repeat of the same message+source per tab (sessionStorage); writes only when
     signed in (`auth.currentUser`); never throws or shows anything to the user; failed writes are
     swallowed. Pure helpers (`shouldReport`, `trimReport`) exported for unit tests.
  2. Load it on all three pages with its own `?v=1`; `appVersion` from `version.json`'s value already
     used by the update check.
  3. teacher.html Settings: an "Error inbox" card shown only when the signed-in email is in
     `SUPER_ADMINS`. Loads newest 50 (`orderBy("createdAt","desc"), limit(50)`) only when the card is
     opened (no listener, no read on page load). Each row: time, role, page, message, short stack
     (expandable), email. "Clear shown" button with confirm deletes the listed docs.
  4. Bump `?v=` on every changed file in every HTML that references it (`scripts/bump-version.mjs`
     where it applies).
- Done when: unit tests pass for filter, trim, cap and dedupe; on the emulator flow (`npm run
  e2e:flows`, add a case) a thrown error on student.html appears in a super admin's Settings inbox
  and a regular teacher sees no card; existing e2e and unit tests pass.

#### T4: QA
- Run `npm test`, `npm run test:rules`, `npm run test:agent`, `npm run e2e`, `npm run e2e:flows`
  (stop leftover emulators on :8080 first). Check `backup.mjs` has no write calls (grep). Run
  `node tools/lms-agent/backup.mjs --dry-run` against the emulator. Write `docs/test-report.md`.
  Failures become tickets.

### After the PR is approved (ian)
0. `npm run backup` needs user env vars `LMS_ADMIN_KEY` and `LMS_OWNER_EMAIL`; run the schedule script from
   the main repo, not a worktree. Backup does not include photos, code, submissionAttempts,
   quizAttempts, invites or joinCodes.
1. `firebase deploy --only firestore:rules` (T2) — before merging T3's code.
2. Merge the PR (Vercel deploys `main`).
3. Run `npm run backup` once by hand, check `G:\My Drive\LMS Backups\`, then run
   `tools/lms-agent/backup-schedule.ps1` to schedule it.

## Now
- Last updated: 2026-12-19
- Branch: `claude/phase-a-safety-net-8f038e` (Phase A built; PR #114 open to `main`; not merged, rules not deployed).
- Proof: `docs/test-report.md`.

## Next
1. ian reviews PR #114, then follow "After the PR is approved" above.
2. Optional: fix test-harness flakiness (Playwright's `python -m http.server` refuses connections under load;
   emulators stay running after a suite and block :8080).
3. Older items still open: clean up stale worktrees; iPhone app (`docs/design-notes/ios-app-plan.md`).

## Open questions for ian
- iPhone distribution after testing: school fee waiver, $99/year, or keep iPhone students on the PWA?
- Should LAC session documents live in this repo at all?

## Log
<!-- newest first, one or two lines per session -->
- 2026-12-19: Built Phase A (T1-T4). Unit 204, rules 95, agent 35, e2e 6, e2e:flows 17 passed (two one-off flakes passed on rerun; agent suite run on port 8180).
- 2026-12-19: Roadmap (`LMS_REVIEW.md`, PR #112 merged). Planned Phase A (backup + error inbox), tickets T1-T4 above; not built yet.
- 2026-11-25: Adopted the shadcn look on branch `feat/shadcn-look` (not committed, not deployed): style.css tokens + light/dark mode,
  `js/theme.js` toggle (teacher topbar, student header), Geist font, DESIGN_SYSTEM.md rewritten, css v63 / teacher.js v127 / sw v49.
  Smoke e2e pass; `quota-budget.test.js` fails to parse on main too (pre-existing). Next: ian reviews signed in, then commit + deploy.
- 2026-11-25: shadcn look prototype in `docs/design-notes/shadcn-prototype/` (open `index.html` through a local server): current vs shadcn-lite on the
  assignment review screen, sample data. ian to choose adopt, blend (navy + fonts) or keep. No live CSS changed. Global skill `shadcn-ui-expert` added.
- 2026-11-24: Wrote `docs/design-notes/ios-app-plan.md` (Capacitor iOS build, screenshot blocking,
  distribution options). Added the orchestrator skill and brief/spec/handoff templates globally. No code changes.
- 2026-11-18: Print chip on assignment rows; gemini.js cache-buster.
- 2026-11-16: Module Publisher and Auto-Grader agents, grader check-all mode, term/week from school calendar,
  "Needs your attention" box for students (#99 to #104).
