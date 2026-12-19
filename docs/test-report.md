# Test report: DepEd Student LMS
## Latest: 2026-12-19 · functional (Roadmap Phase A, ticket T4), emulator and localhost only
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
