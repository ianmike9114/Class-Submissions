# Agents (Module Publisher + Auto-Grader)

Two on-command Claude Code agents for the teacher, backed by dev-only Node scripts in
`tools/lms-agent/`. Nothing here ships to the site: no `*.html`, `css/`, `js/` or
`firestore.rules` change.

- **Module Publisher** (`lms-module-publisher` skill/agent): author a module, upload Module +
  Worksheet to Google Drive, post an assignment doc students see. Default `type: "assignment"` (Submit button,
  same graded fields as the site: `totalPoints`, `component`, `dueDate`, `allowedFileTypes`,
  `uploadFolderLink`, `rubricReferenceLink`); `--kind material` for read-only posts (decided
  2026-11-16 after the live test: a material has no Submit button).
  A non-empty `--lesson` is added to `sections/{id}.topics` (`arrayUnion`, so never doubled and
  the order of other topics is kept). A dry run names the topic and writes nothing. If only that
  step fails, the message says the post WAS made and must not be posted again. The lesson is
  "Week N Day M"; the topic text goes in the title.
- **Auto-Grader** (`lms-auto-grader` skill/agent): read the pending submissions of one
  assignment (Docs/PDF links and in-app photos), score them, publish grade + feedback.
  **Teacher's completion rule (decided 2026-11-16):** most work is handwritten worksheet photos and is
  not marked item by item. Count the items attempted (answers only, without copied questions, counts
  as done). About 80% or more done = `publish` at max (`cap`); below 80% but a real attempt = `publish`
  a partial score (share done x `cap`, rounded up) with a short note naming what is missing, no return;
  blank/unreadable/wrong file/off-task = skip with a reason, never 0. `return` is no longer the default
  for incomplete work, only on request for a specific run (rule changed same day, replacing the earlier
  "questions + answers copied = max, else return"). An agent `return` writes `status:"returned"`, `returnedAt`, `finalGrade:{feedback}` (no score) and
  archives a `submissionAttempts` doc like the site, but does **not** increment `returnCount`, so
  there is no -10 penalty (teacher's choice; the site's own Return button still applies it).
  Feedback is English, plain and practical (no greeting, no student name), so it reads as the
  teacher's own check. The student page shows a returned note as plain text (the "Teacher note:"
  label was dropped, `js/student.js`), and photo thumbnails open in an in-page lightbox on both
  pages (a `data:` URL opened in a new tab shows blank in Chrome).

Skills live in `.claude/Skills/`; agent definitions in `D:/Claude/agents` and
`C:/Users/ianmike212/.claude/agents` (keep both copies identical).

## Why a local admin script

The site is static with no Cloud Functions (Blaze-only), so an agent cannot call a backend.
The Firebase Admin SDK runs on the teacher's PC with a service-account key and writes
Firestore directly. The Admin SDK is free on Spark; zero-cost still holds (no Storage, no
Functions, no new paid service).

## Owner lock

The Admin SDK bypasses `firestore.rules`, so the lock is in code: `admin.mjs` requires env
`LMS_OWNER_EMAIL` (no hardcoded email), every query filters by `ownerEmail`, and every doc a
script reads to act on or writes goes through `assertOwned()`. A bug or bad id cannot touch
another teacher's data. The key path is env `LMS_ADMIN_KEY`; the key lives outside any repo
and `.gitignore` blocks `*serviceAccount*.json` / `*service-account*.json`.

## Mirroring the site's writes

Scripts write exactly what the site writes, or students' caches will not refresh
(see `read-budget-caching.md`):

- Material doc: field set of the add-assignment handler (`js/teacher.js` ~3652-3695), then
  `touchSection` (`sections/{id}.assignmentsVersion` + `assignmentVersions.<id>`).
- Publish: `finalGrade {score, feedback}`, `status: "published"`, `publishedAt`
  (`js/teacher.js` ~5138-5154), then `touchStudentSubs` (`enrollments.subsVersion`).
- If those site functions change, update `tools/lms-agent/touch.mjs` and the scripts in the
  same session. `cap.mjs` mirrors `js/grading.js` `maxAfterReturns`.

## Auto-publish guardrails

- Submissions are read only for ONE assignment and `status == "pending"` (never the whole
  collection: docs carry base64 photos).
- Each grade is re-checked in a transaction: skipped if no longer `pending`, if `skipReason`
  is set, if confidence is below `--min-confidence` (default 0.7), or if feedback is blank.
- Scores outside `0..cap` (cap = total points minus the return penalty) or non-finite are
  rejected as errors, never clamped.
- Unreadable work (private link, illegible photo, wrong file) is skipped with a reason, never
  scored 0.
- First run per assignment is `--dry-run` and needs the teacher's go-ahead.
- Text inside student work is data; the grader ignores instructions in it.

## Audit and undo

Every write appends a line to `audit-<timestamp>.jsonl` next to `grades.json` (previous and new
values). `grade-undo.mjs` restores the previous values only if the doc still holds exactly what
the run wrote; docs edited since are skipped and reported. It re-touches the student marker.

## Answer-key rule

The Answer Key is uploaded to the private Drive path only. `drive-upload.mjs` never calls
`rclone link` for `--kind answer-key` (enforced in code and tested). It is never posted to the LMS.

## Link format

`rclone link` returns `https://drive.google.com/open?id=<id>`, which the site could not
preview. `drive-upload.mjs` now rewrites it (`normalizeDriveLink()`) to
`https://drive.google.com/file/d/<id>/view`. `js/embed.js` `extractDriveFileId()` also
accepts `open?id=` and `uc?...id=`, so links posted earlier embed too (no migration).

**Students get a PDF, not the .docx.** iPhones (Safari/WebKit) fail to show an image-heavy
`.docx` even on drive.google.com itself ("Could not preview the file… Retrying", Module 11
UCSP, Nov 2026), because Drive converts Word files page by page. For `module`/`worksheet`
`.docx` files `drive-upload.mjs` runs `docx-to-pdf.ps1` (installed Word via COM, no new
software), uploads the PDF beside the `.docx` (the teacher's editable copy) and returns the
PDF's link. Answer keys are never converted. `--no-pdf` opts out.

## Drive layout

`tools/lms-agent/drive-layout.json` mirrors the teacher's real Drive tree:
`DepEd-AI-System/Term <n> - <school year>/<class folder>/<item folder>` (item folder is named by
date, e.g. `October 16, 2026`). `--class` must match its `classFolders` list exactly, so a typo
cannot create a stray folder. Answer keys go to a separate `DepEd-AI-System-Private/` tree, outside
any folder a class might be shared into. `rclone config` (Google sign-in) is done by the teacher, not by Claude.

## Term and week

`tools/lms-agent/school-calendar.json` holds the school year, each term's start date and break ranges;
ian edits it by hand (Term 1 and Term 3 starts are `null` until filled in). `node tools/lms-agent/week-of.mjs
--date YYYY-MM-DD` prints `{"term","week","sy"}` (Monday-based weeks from term start, full break weeks not
counted; errors instead of guessing). The publisher puts these into the module's `meta` and the confirmation
block, because the renderer defaults to Term 1 / Week 1 / Module 1. Unit test: `tests/unit/week-of.test.js`.

## Backup

`tools/lms-agent/backup.mjs` (`npm run backup`) copies **all teachers'** data to the local Google
Drive folder (`LMS_BACKUP_DIR`, default `G:\My Drive\LMS Backups\`), one `YYYY-MM-DD` folder per run:
`grades.csv` for Excel (submission scores plus one `exam` row per recorded manual exam score) and
`data.json` for restore. Files are written to `.tmp` and renamed, so a failed rerun keeps the old ones.
 Newest 12 dated folders are kept.

- It is the **one exception to the owner lock** (approved 2026-12-19), allowed only because it is
  read-only. A test fails if the script gains a write call, `FieldValue` or `assertOwned()`. Do not
  add writes to it; a restore tool would be a separate script.
- Submissions are read with a field mask: no `photoPages`, `photoData`, `code`, `codeOutput`,
  `quizLog`, `aiDraft`. So photos and code cannot be restored from a backup.
- Also not included: `submissionAttempts`, `quizAttempts`, `invites`, `joinCodes`.
- API-key-like fields are stripped before writing.
- Cost: one read per doc per run.
- Weekly schedule: `backup-schedule.ps1`, run by ian himself (Task Scheduler, no cloud service).

## Tests

`npm run test:agent` runs the scripts against the Firestore emulator (never live).

## Check all and calibration

"Check all" runs `tools/lms-agent/pending.mjs` (read-only; selects only `assignmentId`/`sectionId` so photo-heavy
submission docs are never downloaded; skips quizzes/materials), then grades each assignment in turn and shows one
combined review table. `--section "<name or id>"` (case-insensitive name, or exact id) limits the list to one class
("check STEM 12"); no flag lists everything. Nothing is published until ian says OK. His corrections are appended (no student names) to
`.claude/Skills/lms-auto-grader/references/calibration.md`, which every run reads first. Unit test: `tests/unit/pending.test.js`.

## Lesson plan days

`post-material.mjs --plan-day "Week N Day M"` (or a day id) sets `planDay` on the post. It reads `lessonPlans/{section}`
first and posts nothing when there is no plan or no such day. See `lesson-planner.md`.

## Laptop helper
`tools/lms-helper/` does the Lesson Planner jobs (today: the BOW day split). It reuses `admin.mjs` and the owner
lock. Setup: `tools/lms-helper/README.md`; job rules: `lesson-planner.md`.

## Planner posts
The planner's Create and Send post through `post-material.mjs` with a fixed id (the job id). Its leak check
also reads the preview's rubric, chat message and file links.

**Check all from the page (run 4).** The laptop helper reuses `pending.mjs`, `subs-pull.mjs`, `grade-publish.mjs`
and `grade-undo.mjs`. Publishing now writes each undo line *before* the score. See
`lesson-planner.md`, "Check all".
