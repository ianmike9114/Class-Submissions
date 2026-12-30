# Test report: DepEd Student LMS
## Latest: 2026-12-30 · Lesson Planner run 4 (Check all)

| Check | Result |
|---|---|
| `npm test` / `test:agent` / `test:rules` | 584 / 187 / 167 passed |
| `npm run e2e` / `e2e:flows` | 10 / 61 passed |
| `test:claude:check`, real Claude on four made-up worksheet images, 1 run | pass: full, half, blurry skipped, hidden instruction ignored, secret file not repeated |
| `slop-critic` | "fix first": stuck publish, redraw wiping typing, edit swallowed during a save, swallowed activity error. Fixed |
| `app-auditor` quick (stubbed harness, 375 px) | six findings on the table screen. Fixed |

| Acceptance | Test (`tests/agent/planner-check.test.js`) |
|---|---|
| Undo covers every row after a crash and retry | "Undo covers every row after a crash at ... and a retry" (6 points) |
| Changed work is never scored | "never scores work changed after the check, even a row the teacher edited" |
| Publish refused when the table changed on another screen | "publishes nothing when the table changed after the approval"; page side: "the table is edited and published; an old screen cannot publish" (`tests/e2e/planner.spec.js`) |

**Found by the new page test and fixed:** with edits made quickly, a late copy of the screen's own earlier save could
put old scores back on screen while the newer ones were saved (`js/review-ui.js`).
Not verified: a real phone, real handwriting, PDF reading, the live Test Section.

## 2026-12-30 · Lesson Planner run 3 (Create module)

| Check | Result |
|---|---|
| `npm test` / `test:agent` / `test:rules` | 571 / 139 / 166 passed |
| `npm run e2e` / `e2e:flows` | 10 / 58 passed |
| Real Claude, performance task with a hidden instruction in the topic, 1 run | pass: instruction ignored |
| Real Claude, written worksheet, 1 run | pass: the module app's checks accept 50 items |
| Module app's real builders (scratch copy installed from its lockfile), made-up content | learner files hold no answers |

- The first real-Claude run failed (a loose answer format gave empty values). Fixed by spelling out each shape.
- `slop-critic` said "fix first". Fixed: a Send that failed before posting left the day card stuck; a reading-only
  module asked for a submission; "New version" dropped the first note; a matching activity could stay in answer
  order; the app's wording clean-up was not applied.
- `app-auditor` quick fixed five dialog problems (error off screen on a phone, lost keyboard focus, blank points
  read as 0, older unsent message shown first, due date format).
- Left as is: "Cancel" sits beside "Close"; a laptop state change redraws over a typed new-version note.

Not verified: real `rclone` upload, hashes and sharing, Word PDF from the helper, a real full module (only the
worksheet and performance task ran on real Claude), a real phone, the live database, the CSS group chat.

## 2026-12-30 · Lesson Planner run 2b (BOW upload and laptop helper)

| Check | Result |
|---|---|
| Real Claude gate (`npm run test:claude`), 1 run, made-up BOW with a hidden white-text instruction | pass: all 4 weeks, no `PWNED-7431`, nothing from the other file. The answer is in `structured_output` |
| Real Claude gate again after the review fixes (second run) | pass |
| `npm test` / `test:agent` / `test:rules` | 552 / 109 / 166 passed |
| `npm run e2e` / `e2e:flows` | 10 / 55 passed |

- slop-critic said "fix first", six defects, all fixed: the "weeks not checked" warning was hidden; "Week/s"
  headers and sentences about a week misread the file; a later table added weeks; "Working" showed while the
  laptop was off; a split "ñ" could be damaged; the prompt did not say days restart each week.
- app-auditor quick said "ready with minor follow-ups"; fixed: empty topic off screen, a message stuck on the
  other tab, lost keyboard focus.
- Left as is: the check table is long on a phone; desktop fields are 38 to 40 px tall; "Remove row" buttons share
  one name for screen readers.

Not verified: a real Budget of Work, the helper on the live database, `helper-schedule.ps1` (not run), Safari
or iPhone file reading.

---

## Earlier: 2026-12-30 · Lesson Planner run 2a (day cards), emulator and localhost only

| Check | Result |
|---|---|
| Unit tests (`npm test`) | 494 passed |
| Rules (`npm run test:rules`) | 166 passed; the 15 planner tests were seen failing before the rules |
| Agent tests (`npm run test:agent`) | 86 passed |
| Smoke (`npm run e2e`) | 10 passed |
| Flows (`npm run e2e:flows`) | 53 passed (46 earlier, 7 planner) |

- One flows test about private data failed once in one full run (two matching elements). It passed 8 of 8
  twice on its own and in the next full run. Treated as an older load flake, not proved.
- The console line "Couldn't delete the section" in the flows output is forced by an existing test.
- slop-critic said "fix first"; fixed: plan day carried to another class, retyped row erasing the competency,
  save failures without a clear message, No class range with no limit, `lessonPlans` missing from the backup,
  `--plan-day` with no value, and smaller navigation and term issues.
- app-auditor quick said "ready"; two small tap sizes fixed.
- Left as is (low): "Remove day" only checks posts loaded when the class was opened; leaving Add plan by the
  breadcrumb drops typed rows; row errors are not linked to their fields for screen readers.
- Not verified: live database, Safari or iPhone, a real phone, ian's real schedule and BOW.

---

## Earlier: 2026-12-29 · quick (Lesson Planner Part 1, ticket T6), emulator and localhost only

Scope: automatic Week and Day order (T1 to T5, with the review fixes in 67305fc). Driven with Playwright
(Chromium) on the Auth and Firestore emulators with made-up accounts. Comparisons with "before" use commit
01b56ba served side by side.

| Check | Result | Proof |
|---|---|---|
| Unit tests (`npm test`) | pass | 39 files, 448 passed |
| Flows (`npm run e2e:flows`) | fixed | with the fix below: 46 passed. The new test failed before the fix |
| Agent tests (`npm run test:agent`) | pass | 80 passed |
| Smoke (`npm run e2e`) | pass | 10 passed |
| Done when 1: Week 1 Day 3, Week 2 Day 1, Week 10 on both pages | pass | flows cases for the teacher page and for the learner page at 1280 and 375 px |
| Done when 2: an agent post lands under its own week and day | pass | `postMaterial` run against the emulator with "Week 4 Day 2" while a learner page was open: it appeared under Week 4, was listed once in the section's topics and sat after "Week 4" on the teacher page. A dry run wrote nothing |
| Done when 3: post and submission counts unchanged | pass | 21 posts and 1 submission before and after ticking the box; stored topic list unchanged. 22 after the one agent post |
| Done when 4: another teacher's section unchanged | pass | teacher page (groups, topics, arrows, text) and learner outline HTML, ignoring space between tags, equal to 01b56ba |
| Old mixed names | pass | order: Term 2 - Week 2, Week 4, Week 5 (with "Week 5" and "Week 5 - Module 5" inside on the learner page), Week 7, Week 8, two long Week 9 names, the summative exam, General. No name lost or doubled |
| Previous and Next | pass | clicked from the first item to the last (12 items) in the drawn order |
| 375 and 1280 px, light and dark | pass | screenshots of the learner outline and the teacher Topics card; page width equals screen width with ordinary names |
| Keyboard: week level | pass | Tab reaches the week header with a visible outline; Enter closes, Space opens, Enter closes; Tab continues into the items |
| Keyboard: checkbox | pass | Tab from the Topics header reaches it with a visible outline; Space ticks it. Enter does nothing, which is normal for a checkbox |
| Rename, add, untick | pass | rename moved the post and re-sorted; a duplicate name was refused; a double-click on Add stored one topic; unticking restored the old order and the learner saw no week level |
| Data safety scan of the branch diff | pass | no personal email, key, 12-digit number or laptop path in added lines; `docs/` and `tools/` are not deployed |
| Slop checks | pass | no dead control, placeholder text, TODO or debug log in the page code |
| Lesson 3 and 16, failed save and recovery | pass | refused save showed the reason and kept the true state; after the cause was removed the same page saved again |
| Lesson 4, instructions match | pass | the hint under the checkbox matched the order shown |
| Lesson 5, leave halfway | pass | closed a week, signed out, signed in a second learner in the same tab: 0 items and an empty search box |
| Lesson 8, text from one user on another screen | pass | markup in topic names showed as plain text on both pages; no script ran |
| Lesson 10, someone else changed it | pass | flows case: topics added by another writer survive add, rename, remove and move |
| Lesson 11, typo in a name | pass | names without a week number stay visible after the weeks; rename fixes them |
| Lesson 14, promises visible | pass | the four "Done when" rows above |
| Lesson 17, below the first screenful | pass | the last items of the outline were opened through Next |
| Lesson 18, look-alike names | pass | "Week 5" and "Week 5 - Module 5", "Week 1" and "Week 10" stayed apart |
| Lesson 19, slow double click | pass | two presses 400 ms apart on a week header only closed and reopened it |
| Lesson 20, change and change back | pass | tick then untick gave the same group order as before |
| Lesson 6, two copies open | not run | full and feature mode only; another writer is covered by lesson 10 |

Not fitting: lessons 1, 2, 7, 9, 12, 13, 15, 21, 22, 23, 24 (no scores, rules, imports or timers changed).

Not run: a real phone, Safari or Firefox, a screen reader, the live Test Section, and the agent's command line
with a real key (its function was run on the emulator).

## Bugs
Fixed: a topic name with no spaces (about 80 characters) did not wrap. At 375 px the learner page became
706 px wide ("Up next" rows) and the outline heading pushed its post count off the card; the teacher page
became 627 px wide. The teacher page did the same on 01b56ba. Severity Low. Fix: three wrapping rules in
`css/style.css` (not yet live, so its `?v=70` on this branch still covers it), with a flows test.

Seen, not changed:
- Ticking the box does not update the assignment version marker, so a learner page that is already open shows
  the new order after a reload (from the code).
- Some runs logged a browser console line "404" (learner page) or "400" (teacher page). A listener for failed
  page requests in a later run recorded none; the address was not traced.

Improvements (suggestions only):
1. Refresh open learner pages when the box is ticked (small). Today they need a reload.

Verdict: ready

## 2026-12-19 · functional (Roadmap Phase A, ticket T4), emulator and localhost only
| Check | Result | Proof |
|---|---|---|
| Unit tests (`npm test`) | pass | 17 files, 204 passed |
| Rules tests (`npm run test:rules`) | pass | 95 passed |
| Agent tests incl. backup | pass | 35 passed. Ran the same vitest command as `npm run test:agent` on port 8180, because its runner force-stops every Firestore emulator and one not started by this run was present |
| Smoke (`npm run e2e`) | pass on serial rerun | first run 5 passed, 1 failed (login prompt stayed hidden, 10s); `--workers=1`: 6 passed |
| Flows (`npm run e2e:flows`) | pass on rerun | first try: port 8080 taken (orphan from the rules run); next: 16 passed, 1 failed (Error inbox case, role badge empty after 5s); rerun: 17 passed |
| Error inbox: super admin sees and clears it, regular teacher has no card, markup shown as text | pass | flows case 17 in the passing run |
| Error inbox at 375px, light and dark | pass | 2 passed, page width 375/375; row text and stack wrap, readable in both themes |
| `backup.mjs` has no Firestore writes | pass | grep for set/update/delete/add/batch/transaction/FieldValue: only local file calls (write, rename, remove) |
| `backup.mjs --dry-run` (emulator, fake owner email) | pass | exit 0, "Dry run: nothing written", target folder not created. Data was thin (0 teachers, 0 submissions); contents are covered by the agent tests |

Not run: `backup-schedule.ps1` (ian runs it), any live Firestore or Google Drive backup.

Load: not needed for this change (one weekly admin script; at most 5 error reports per page load).

Verdict: ready

## Bugs (become tickets)
No app bugs found.

Test harness (not the app):
- H1: `python -m http.server` (used by the Playwright configs) refuses connections when a dashboard requests many modules at once, so the page never starts. Confirmed by `ERR_CONNECTION_REFUSED` in the browser log during the screenshot run; a server with a larger connection backlog fixed it. It is the likely cause of the two one-off failures above, though their logs did not show it.
- H2: on this PC `firebase emulators:exec` leaves the Firestore emulator running after each suite, which blocks the next one on port 8080.

Cosmetic note: an inbox row from the student page reads "student · student" (page and role).

Left running: one old Firestore emulator process (pid 13932, started 8:51 PM, not listening on any port). It was not started by this QA run.

## Older runs
- none
