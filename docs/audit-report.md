# Audit report: DepEd Student LMS (Class Submissions)
## Latest: 2026-12-29 · quick · ~12 min (site monitor branch; emulator and fakes only, fictional accounts)
Scope: what `feature/site-monitor` adds over main (uptime check, failed dashboard loads in the Error inbox). Playwright and Node only; no browser of the user, no production, nothing sent to GitHub.

| Check | Result | Proof |
|---|---|---|
| Tests | pass | `npm test` 31 files, 333 passed; `npm run e2e` 10 passed; `npm run e2e:flows` 29 passed |
| Public wording of the database result | fixed | test red, then green; issue and log now say "unexpected answer (HTTP n), see the monitoring notes" |
| Failed load on student.html reaches the Error inbox | pass | emulator flow: load made to fail, one row for the super admin |
| Failed load on teacher.html reaches the Error inbox | pass | new flow test; it fails when the teacher.js event line is removed |
| Queued while database unreachable, sent after reload | pass | new flow test (emulator port blocked): nothing stored while blocked, then one "sent late" row, still one after another reload |
| Queued report and a different user on the same browser | pass | same test: not sent for the second user, sent when the first signs in again; fails when the own-user filter is removed |
| Error banner and Try again | pass | banner text asserted on both pages; Try again while still failing keeps one report; after the cause is cleared it removes the card. Teacher page has no Try again button, as before |
| Workflow YAML | pass | parsed with js-yaml: schedule, dispatch input, permissions, steps |
| Script failure path | pass | real command line, fake `gh` and `fetch`: open, unchanged (no write), changed (comment), recovered (closed), quiet, test alert, broken `gh` exits 1 |
| Data safety | pass | no keys, LRNs or real addresses in added lines |
| Web rules: 375px, Chrome click-through | not run | no layout change; the user's browser was off limits (mobile smoke passed) |
| Web rules: new version loads after release | not run | not released |
| Lessons 5, 8, 16 | pass | queue is per user; inbox shows markup as text; card clears once the cause is gone |
| Lesson 13 | not run | losing the connection exactly during a send was not timed |
| Other lessons | not run | the screens they cover are unchanged on this branch |

Fixed this run: 1 (neutral wording in scripts/uptime-check.mjs, its test and docs/design-notes/monitoring.md). Tests added: 2 flow tests and a Try again step.
Needs ian's OK: none.
Not fixed (Low): two tabs open at the same moment could each send the same queued report once (the in-flight guard is per page; not tested).
Unverified: the scheduled run on GitHub, the alert email, the real `gh` calls and the live URLs (needs merge to main, then the `test_alert` run); what a used-up daily quota answers to a signed-out read.
Improvements (suggestions only): none.
Suggested lessons: text a script writes to a public repository (issues, logs) must not describe a possible security weakness.
Verdict: ready to open the pull request; confirm the alert with `test_alert` after merge.

## Older runs
- 2026-12-21 · feature · fix first (cache bump only) · fixed 3. Open then: Student Lists "+ Add to list" does nothing on blank text; intermittent load timeout after a hard reload on the emulator. Detail in git history.
- 2026-12-21 · quick · ready · fixed 1 (placeholder real-looking names in js/teacher.js)

## 2026-12-30 · quick, report only · Check all screen (ticket 4-6)
Stubbed Playwright harness at 375px, 40 made-up rows; job and database calls faked. No app or test file changed.

| Check | Result | Proof |
|---|---|---|
| Unit tests | pass | `npm test`: 46 files, 583 passed |
| Bad score (55 of 50, blank) | FAIL | Publish disabled, no reason, box unmarked (findings 1-2) |
| Messages reachable on a long table | FAIL | status line was about 10,200px above the Publish button |
| Back while a save is running | FAIL | no confirm asked (finding 3) |
| E2E, rules, emulator flows, real phone, screen reader | not run | outside this stubbed report-only pass |
| Lessons 3, 8, 10, 16, 17, 19 | not run | need the emulator flows; other lessons not fitting this screen |

Findings (all in js/review-ui.js), ranked:
1. High, :28 and :193: "Saved", "Couldn't save" and "table changed" show only at the top. Fix: put the message beside Publish, or make both a sticky bottom bar.
2. High, :177 and :209: one bad or blank score disables Publish among 40 rows with no explanation. Fix: `aria-invalid`, red border and row text; by the button "1 score needs fixing: <name>".
3. Medium, :34 and :227: `dirty` is cleared before the save finishes, so Back leaves silently; a failure then goes unseen (from code). Fix: count saves in progress and include it in the Back check.
4. Medium, :174-179: every row's fields are named only "Score (of 50)", "Action", "Feedback". Fix: `role="group"` with `aria-label` of the learner on the row.
5. Low, :177: no `inputmode`; some phones show the full punctuation keyboard. Fix: `inputmode="decimal"`.
6. Low, :133 and :193: focus is on the page body after the table draws, and progress is not announced. Fix: focus the state line (`tabindex="-1"`) on a state change; `role="status"` on it.

Verdict: fix first (findings 1 and 2).
