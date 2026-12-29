# lms-agent (dev-only admin scripts)

Local Node scripts the Module Publisher and Auto-Grader agents call. They use the Firebase
Admin SDK, which **bypasses `firestore.rules`**; every script is locked to `LMS_OWNER_EMAIL`
(one exception: the read-only `backup.mjs` reads all teachers).
Not deployed. See `docs/design-notes/agents.md`.

## One-time setup (you do this yourself)

1. Firebase Console > Project settings > Service accounts > Generate new private key. Save the
   JSON **outside any repo** (for example `D:\Claude\secrets\lms-admin.json`). Never commit it.
2. Set environment variables (PowerShell, then reopen the terminal):
   ```
   setx LMS_ADMIN_KEY "D:\Claude\secrets\lms-admin.json"
   setx LMS_OWNER_EMAIL "your.teacher.email@gmail.com"
   ```
3. `npm install` in the repo root (installs `firebase-admin`, dev-only).
4. For Drive uploads: install rclone, then run `rclone config` and create a Google Drive remote
   named `gdrive` (Google sign-in is done by you).
5. `drive-layout.json` already matches your Drive tree (`DepEd-AI-System/Term <n> - <school year>/<class folder>/<item folder>`). Add a new class folder name to its `classFolders` list when you create one in Drive.

Without a key, scripts talk only to the emulator when `FIRESTORE_EMULATOR_HOST` is set.

## Commands (run from the repo root)

```
node tools/lms-agent/lms-list.mjs [--section <sectionId>]
node tools/lms-agent/pending.mjs [--json] [--section "<name or id>"]   # read-only pending counts per assignment
node tools/lms-agent/answer-key.mjs --from-content <module-content.js> --out <key.json> | --check <key.json> | --save <key.json> --assignment <id>
node tools/lms-agent/post-material.mjs --section <id> --title "Module 1" --link "<url>" [--kind assignment|material] [--points 50] [--component written|performance] [--due 2026-11-20] [--file-types document|image|code|video] [--rubric-link "<url>"] [--lesson "..."] [--plan-day "Week N Day M"] [--instructions "..."] [--allow-download] [--protect-file] [--answer-key <key.json> | --no-answer-key] [--dry-run]
#   --kind assignment needs one of the two answer-key flags.
#   --kind material (default for back-compat) has no Submit button; --kind assignment needs --points.
node tools/lms-agent/subs-pull.mjs --assignment <id> --out tools/lms-agent/out/<id> [--compare-graded]
node tools/lms-agent/grade-publish.mjs --assignment <id> --grades tools/lms-agent/out/<id>/grades.json [--dry-run] [--min-confidence 0.7]
node tools/lms-agent/grade-report.mjs --assignment <id> --grades tools/lms-agent/out/<id>/grades.json
node tools/lms-agent/grade-undo.mjs --audit tools/lms-agent/out/<id>/audit-<timestamp>.jsonl [--dry-run]
node tools/lms-agent/drive-upload.mjs --file module.docx --kind module|worksheet|answer-key --term 2 --sy 2026-2027 --class "Grade 10 - Orchid - CSS" --folder "November 16, 2026" [--dry-run] [--no-pdf]
# module/worksheet .docx: also uploads a Word-made PDF; the share link is the PDF (iPhone-safe)
```

`grades.json` is an array; see `grades.example.json`. Every entry has `submissionId` and `action`
(`publish` by default, `return` or `skip`; old `skipReason` still means skip). `return` = sent back for revision with **no**
`returnCount` increment (no -10 penalty), archived under "Previous attempts"; undo reverts it.

| Field | Meaning |
|---|---|
| `done`, `total`, `parts` `[{part, done, total}]` | Required to publish. Whole numbers, 0 < done <= total; parts add up |
| `score` | Must equal the completion rule (>= 80% done = cap, else done/total x cap rounded up) unless `overrideReason` is given. Never 0 |
| `basis: "rubric"`, `criteria` `[{name, score, max}]` | Non-worksheet work: replaces done/total/parts. `max` adds up to `totalPoints`; `score` is the sum, capped |
| `feedback`, `confidence` | Blank feedback or confidence under 0.7 = skipped |
| `recount` | Required for a real publish of anything on the second-look list. Worksheet `{done, total}` (over one item apart = refused); rubric `{score}` (over 10% of totalPoints apart = refused); return `true` |
| `flagReviewed: true` | Needed to publish or return a flagged submission; only after the teacher decides |
| `teacherNote` | One private line on any action; shown under "Notes for you" in the dry run and report |
| Flagged `skip` | May carry `done`, `total`, `parts`, `score`, `confidence`, `recount`, `correct`, `checked`, `wrongItems`, checked like a publish; shown as "If cleared: ..." |
| `correct`, `checked`, `wrongItems`, `misconception` | For the report only. Never change the score, never written to Firestore |

**Preview.** `--dry-run` writes `preview.json` next to `grades.json`. A real run needs one that matches the file
exactly (same `--min-confidence`) and is under 24 hours old. `subs-pull` deletes it.

**Review table.** The dry run also prints one row per entry: student, action, done/total, score/cap,
correct/checked, wrong items, and feedback or reason. The report shows item labels as "Multiple Choice 3, 7"
using the key (raw labels without one).

**Changed work.** `subs-pull` records each `submittedAt` and `returnCount`. If the live submission differs
(the student resubmitted), publish and return refuse it: pull again.

**Feedback guard.** Refused: mentions AI, the grading script or confidence ("your script has no output" is
fine); over 300 characters; a partial score that names no item/part/page number and no word from the
least-finished part; answers ("the correct answer is", "item 2 is True", a long answer from the key);
the student's name. Names that are ordinary words (May, One, Grace, Mark...) are refused only when they
address the student. Limits: a reworded answer, a short answer on its own, or a name not on the pulled
record is not caught.

**Copy check.** `subs-pull` hashes every photo (sha256) and lists in `flags.json` and each `meta.json`: the same
photo from different students, one student with two submissions, and one photo used twice in a submission.
It only finds identical files: a new shot, crop or re-compressed copy of the same page is not noticed.
It compares what it just pulled with earlier pulls still in the folder, at no extra read. Already-graded
submissions are read only with `--compare-graded`, because each document carries its base64 photos.
Documents read = 1 (assignment) + pending ones, plus graded ones with that flag (an empty query counts 1);
the script prints the number. A flag is a question for the teacher, never a penalty.

**Report.** `report.html` is written next to `grades.json` from local files only. It holds student names: keep it
in `tools/lms-agent/out/` (the script refuses other folders inside the repo).

## Answer key, in running order

1. Render the module, then `answer-key.mjs --from-content` on the same content file (its structured fields
   are the ones the printed key is made from). Other modules: write the JSON (`answer-key.example.json`).
   Each worksheet activity is one part; the pretest is left out.
2. `drive-upload.mjs --kind answer-key`: goes to `privatePath`, never gets a share link. Its Drive file id is
   read with `rclone lsjson` into `private/answer-key-files.json`; a failed lookup only warns.
3. `post-material.mjs --kind assignment --answer-key <key.json>`: validated first, saved as
   `private/answer-keys/<assignmentId>.json`, never written to Firestore.
4. `subs-pull` puts the key's path and part totals in `assignment.json`; the grader reads it.
5. `grade-publish` and `grade-report` load it themselves: parts, totals and `wrongItems` labels must match,
   `checked` excludes open items, rubric scoring needs `overrideReason`. It never changes a score.
   Without a saved key (older modules) grading works as before and says so.

`private/` and `out/` are git-ignored and in `.vercelignore`. The key exists **only on this computer**: it is
not in Drive as JSON or in the backup. Posting refuses a link to a recorded key file, and text that reads
like the key (an answer of five or more words, three or more numbered answers, "correct answer is"). One
short answer, a reworded answer, or a key file uploaded by hand is not detected.

## Before releasing a rules change (read-only, all teachers)

```
node tools/lms-agent/precheck-rules.mjs   # counts and document ids only, writes nothing
```

## Moving class lists and quiz questions to the private records (all teachers)

```
node tools/lms-agent/move-private-data.mjs                                   # dry run, writes nothing
node tools/lms-agent/move-private-data.mjs --apply --backup-dir <dir> --live # dir outside the repo
node tools/lms-agent/move-private-data.mjs --undo <backup file> --live
```

`--live` is required for `--apply` and `--undo` unless `FIRESTORE_EMULATOR_HOST` is set. The backup
holds names and quiz questions: keep it outside any repository. Release the rules, then the pages,
then run this. Anything it lists as skipped stays as it was until fixed and run again.

## Weekly backup (read-only, all teachers)

```
npm run backup               # writes <LMS_BACKUP_DIR>/<YYYY-MM-DD>/grades.csv and data.json
npm run backup -- --dry-run  # reads and prints counts, writes nothing
powershell -ExecutionPolicy Bypass -File tools/lms-agent/backup-schedule.ps1   # schedule Sundays 8 PM (asks Y first)
```

`LMS_BACKUP_DIR` defaults to `G:\My Drive\LMS Backups\` (Drive for desktop syncs it). The newest 12
dated folders are kept. The backup holds student names and grades: keep that Drive folder private.
Submitted photos and code are **not** backed up.

## Tests

`npm run test:agent` (Firestore emulator, never live).
