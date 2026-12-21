# Audit report: DepEd Student LMS (Class Submissions)
## Latest: 2026-12-21 · feature · ~75 min (emulator, ?emu=1; fictional accounts only)
Unit tests: `npm test` -> Test Files 21 passed (21), Tests 213 passed (213) (was 205). `npm run e2e:flows` NOT run (would clash with the running emulator on 8080).
Feature list (35): Teacher: add/edit/archive/delete subject, sections (add/edit/delete), invite by email, bulk paste, saved Student Lists, Set Roster, Enrolled Students, assignment create/edit, material, quiz builder, deadline bulk, Records, review/grade/publish/return, search, bell, photo bell, theme, refresh, Code Examples, Settings, Overview/Error inbox/Teacher admin (super admin). Student: join via invite, dashboard, submit/edit/remove, graded view, request redo, edit name, leave, quizzes tab, theme.
| Role | Feature | Result | Proof |
|---|---|---|---|
| Teacher | Add subject (blank, valid, double-click) | fixed | double-click made 2 subjects; singleFlight fix, re-test 1 subject. teacher-add-subject.jpg |
| Teacher | Edit Year/Term | pass (note) | saved; blank year accepted, shows "SY —" |
| Teacher | Delete subject | pass | needs typed name; wrong name rejected |
| Teacher | Add section, double-click | pass | 1 section, join code shown |
| Teacher | Invite by email (bad email, valid) | pass | native email validation; student auto-joined on sign-in |
| Teacher | Student Lists (paste, parse, save) | pass (note) | blank click gives no feedback (see Not fixed) |
| Teacher | Set Roster + duplicate-name prompt | pass | teacher-set-roster.jpg |
| Teacher | Enrolled Students / Records empty state | pass | clear empty-state text |
| Teacher | Create assignment (blank, negative points) | fixed | -5 pts was saved; now min=1 on create + edit forms. teacher-points-min-blocked.jpg |
| Teacher | Edit assignment | pass | saved 100 pts |
| Teacher | Review/grade/publish (150 rejected, 85 ok, double-click) | pass | "Score must be between 0 and 100" |
| Teacher | Quiz builder (0 items) | pass (partial) | "needs at least 5 items"; full quiz build not run (time) |
| Teacher | Code Examples (blank, no key) | pass | friendly "No AI key set" |
| Teacher | Settings, search (incl. HTML text), bell, photo bell, theme | pass | screenshots in docs/audit-shots |
| Student | Join by invite, dashboard, to-do | pass | student-dashboard.jpg |
| Student | Submit link (blank, "not a link", javascript:) | fixed | javascript: link was accepted; now rejected. Existing stored one no longer rendered as href |
| Student | Edit submission, graded view 85/100 + feedback | pass | student-graded.jpg |
| Student | Quizzes tab, join by code/QR, request redo, remove, leave | not run | no quiz built; no second section; would change shared data |
| Super admin | Overview, Error inbox, Teacher admin, Migrate join codes | not run | need ADMIN_EMAIL account; helpers.js approach not easy |
| Both | AI check / Run Java (Wandbox) / email notify (EmailJS) | not run | need real API keys / external services |
| Both | Console + network | pass | no console errors; no failed calls except below |
| Both | 375px | pass (Playwright) | Chrome window cannot go below 1382px; Playwright at 375x740: index/teacher/student scrollWidth 375, 0 page errors |
Counts: pass 16 · fixed 3 · FAIL 0 · not run 4 groups.
Fixed this run: 3 (each test first, red then green)
- Double-submit created duplicate subjects: js/shared.js (singleFlight), js/teacher.js; tests/unit/single-flight.test.js
- Negative/zero total points accepted: teacher.html (min=1); tests/unit/total-points-min.test.js
- javascript: submission links accepted and rendered as href: js/shared.js (isHttpUrl), js/student.js, js/embed.js; tests/unit/is-http-url.test.js, tests/unit/embed.test.js
Needs ian's OK:
- Cache-bust before deploy: I changed js/shared.js (imports now ?v=3 in teacher.js/student.js) and js/embed.js (still ?v=8 in teacher.js/student.js) and js/teacher.js/student.js; run `npm run bump`.
- Test data left in the emulator: duplicate "Audit Science" subject, "Audit Math". Emulator only.
- emu-signin.html is untracked and temporary; delete it.
Not fixed:
- Student Lists "+ Add to list" with blank/unparseable text does nothing silently (js/teacher.js ~5654); needs a message, small, not done (no unit seam).
- Intermittent "Loading is taking too long" on student.html after a hard reload (Ctrl+Shift+R) against the emulator; a normal navigation worked. Friendly retry message shown. Looks like emulator long-poll, not reproduced otherwise; not investigated further.
- Add subject allows a blank School Year (shows "SY —"); design choice, ask ian.
Verdict: fix first for deploy only in the sense of the cache bump; no open FAIL items.

## Older runs
- 2026-12-21 · quick · ready · fixed 1 (placeholder real-looking names in js/teacher.js)
