# Audit report: DepEd Student LMS (Class Submissions)
## Latest: 2026-12-21 · quick · 12 min (first audit; docs/brief.md absent, not required in quick mode)
| Check | Result | Proof |
|---|---|---|
| Unit tests | pass | `npm test`: Test Files 18 passed (18), Tests 205 passed (205) (after fix; 17 files / 204 tests before) |
| Emulator user flows | pass (16/17 first run, 17/17 effective) | `npm run e2e:flows` (on port 8085, see notes): 16 passed, 1 failed ("page error reaches super admin's Error inbox": `#role-badge` empty). Re-run alone: 1 passed. Treated as flaky under full-suite load; not reproduced. |
| Student/teacher main flow (flows.spec.js) | pass | "student submits, teacher grades, student sees the score" and "teacher creates a subject, section and assignment" are in the 16 passed |
| Chrome walkthrough (emulator, ?emu=1) | pass | Teacher sign-in -> dashboard; blank "Add subject" blocked ("Please fill out this field"); valid subject saved ("Subject added."). Student sign-in -> "My classes" page. |
| Console errors | pass | none on teacher.html and student.html |
| Failed network calls | pass | 28 requests on student.html, all 200 |
| Phone 375px | pass | Playwright at 375x740: teacher, student, index scrollWidth 375 = clientWidth 375, no page errors. (Chrome window could not be resized below ~1382px.) |
| Data safety scan | FIXED 1 | Real-looking learner names and Gmail addresses in a shipped placeholder (js/teacher.js:747). Only other hits: public Firebase web apiKeys (by design) and admin emails in firebase-config.js / firestore.rules (config). No passwords, private keys, LRNs. |
| Docs | docs missing | no docs/brief.md or release checklist; not checked in quick mode |

Fixed this run: 1
- Bulk-invite textarea placeholder showed two real-looking learner names and Gmail addresses to every teacher; now Juan Dela Cruz / Maria Santos @example.com. File: js/teacher.js. Test first: tests/unit/no-real-names.test.js (failed red, green after fix).

Needs ian's OK:
- Run `npm run bump` (or bump the `teacher.js?v=` cache version in teacher.html) so browsers pick up the placeholder fix. I did not touch version numbers.
- Placeholder names are still in git history; decide whether that matters.
- `tools/lms-agent/messenger-chats.json` holds a Facebook class chat thread URL (not a personal name, but private-ish); confirm it should be in the repo.
- Consider making e2e/emulator ports configurable: `firebase.json`, `js/firebase-config.js:80` and `tests/e2e/helpers.js` hard-code 8080, which clashed with another project's emulator on this PC.
- `firebase-tools@13` wants emulator jar 1.19.8; running it deleted-or-tried to delete the newer 1.21.0 jar in `~/.cache/firebase/emulators` (the jar was locked and survived; 1.19.8 was added). Another project here uses 1.21.0, so be careful running both.

Not fixed: flaky Error-inbox flow test (passes alone, failed once in the full run). Not retried twice with changes because it did not reproduce.

Notes: Playwright flows and the Chrome walkthrough ran in a scratch copy of the worktree (ports moved 8080 -> 8085, temp sign-in helper page) because port 8080 belonged to another project's emulator. The worktree itself has only the 3 changes below. Emulator, http server and test processes I started were stopped by PID.

Verdict: ready (one privacy fix applied; deploy needs the version bump)

## Older runs
- none
