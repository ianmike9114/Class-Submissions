# Handoff: Class Submissions LMS

Read this first when you come back. A cold session must be able to start from this file alone.
Replace "Now" and "Next" each session instead of piling up old lists.

## Current job: Lesson Planner and agent buttons, run 1 of 5 (Part 1, timeline fix)

### Goal
ian (DepEd teacher) sees lessons in Term > Week > Day order, on his page and on the learners' page, and posts
made by his module agent land in the right place. Later runs add Budget of Work day cards, a Create module
button and a Check all button. What and why: `docs/brief.md`. Structure: `docs/spec.md`. Look and flow:
`docs/design-notes/lesson-planner-prototype/`.

### Approved decisions
- Test command: `npm test`. Also `npm run e2e`, `npm run e2e:flows`, and `npm run test:agent` for `tools/lms-agent`.
- Base branch: `origin/main` at `dcb1cf3` or later. **Never the local `main`**: it is 13 commits behind the live
  site and has 11 commits that were never pushed (see T0).
- Work branch: `feature/lesson-planner` (worktree `.claude/worktrees/lesson-planner`). This plan is committed there.
- The live site has real learners. Existing topics, posts, submissions and links are never rewritten.
- One part per run, one branch and one pull request each. Push, pull request, merge, rules deploy and any
  live data need ian's OK every time.
- Part 1 has **no `firestore.rules` change** and adds **no Firestore reads**.
- The repository is public: no keys, learner names, chat links or Budget of Work files in commits.
- Zero cost: no Firebase Storage, no Cloud Functions.
- Only ian sees new teacher controls: signed in as `ADMIN_EMAIL` **and** `state.viewAsEmail === ADMIN_EMAIL`.
  Check it inside `teacher.js` with names already imported there. `isSuperAdmin()` is not enough, because there are two.
- **Never edit `js/firebase-config.js`.** It is imported without a `?v=`, so on a slow connection a new page can load
  the old cached copy, and a missing export stops the whole page for every teacher.
- Git has no identity set on this Windows account. Commit with the GitHub noreply identity already used by the
  plan commit (`git log -1 --format='%an <%ae>' -- docs/spec.md`; check it ends in `noreply.github.com`), through `git -c user.name=... -c user.email=...`. Never a
  personal email address: the repository is public.
- Every new worktree: run `npm ci` first. The main checkout's `node_modules` is incomplete.
- **Java 17** (Temurin) was installed on 2026-12-29 for `test:rules`, `test:agent` and `e2e:flows`. If `java` is not
  found, the shell started before the install: add `C:/Program Files/Eclipse Adoptium/jdk-17*/bin` to PATH for that shell.
- Set a different `PW_PORT` in each worktree. Playwright reuses any server already on port 8420, so tests could pass
  against another worktree's code.
- Until T0 is merged, never run `test:agent` while `e2e:flows` runs: the old runner stops every Firestore emulator.
- Build on Sonnet 5.6. Test first, then code.

### Tickets
| ID | Title | Agent | Status | Depends on |
|---|---|---|---|---|
| T0 | Save the 11 unpushed agent commits | engineer | done | - |
| T1 | Topic sorting helper | engineer | done | - |
| T2 | Teacher page: automatic order, safe topic saves | engineer | done | T1 |
| T3 | Learner page: Week > Day outline | engineer | done | T1 |
| T4 | Agent posts register their topic | engineer | done | T0 |
| T5 | Notes and version bump | engineer | done | T2, T3, T4 |
| T6 | Check: `slop-critic`, then `app-auditor` quick | slop-critic, app-auditor | done | T5 |

T0 and T1 can run together once Java is installed; T1 alone can start without it. T2 and T3 touch different pages, but both use the e2e emulators, so run their
e2e tests one at a time. T0 is its own branch and pull request.

#### T0: Save the 11 unpushed agent commits
The answer key, grading rules, copy check and report work of 2026-12-23 exists only in the local `main`
(`fdc101c` to `9b40f4a`). Parts 3 and 4 need it.
- Do:
  1. In a new worktree: branch `feature/agent-answer-key` from local `main`, then merge `origin/main` into it.
     Do not rebase, reset or force anything. Do not touch the main checkout, which has unrelated unsaved work.
  2. The only expected conflict is `.vercelignore`. Keep every line from both sides.
  3. Check that `tools/lms-agent/private/` and `tools/lms-agent/out/` are git-ignored and hold no tracked file.
  4. Check every commit for real learner names, keys, answer keys and private links before anything is pushed.
- Done when:
  - `npm test` and `npm run test:agent` pass on the merged branch.
  - `git diff origin/main --name-only` lists no `js/`, `css/`, `*.html` or `firestore.rules` file.
  - `git merge-base --is-ancestor main feature/agent-answer-key` exits 0, so no commit was lost.
  - A list of the changed files is ready for ian. **Stop before pushing.**

#### T1: Topic sorting helper
- Files: new `js/topic-order.js`, new `tests/unit/topic-order.test.js`. No page code, no Firebase import.
- Do: export
  - `parseTopic(name)` returns `{ week, day }` or `null`. Case does not matter. Accepts "Week 5",
    "Week 05 Day 3", "Term 2 - Week 2", "Week 5 - Module 5", "Weeks 3-4" (uses 3). `day` is `null` when absent.
    A "Day" with no "Week" returns `null`.
  - `sortTopics(names, managed = [])` returns a new array with every input name once: weeks by number; in a
    week, names without a day first, then days by number; ties keep `managed` order, then input order; names
    with no week after all weeks, in `managed` order, then input order; "General" last.
  - `weekGroups(names, managed = [])` returns `[{ week, topics: [{ name, day }] }]`, with `week: null` for the rest.
  - `applyTopicOp(topics, op)` for `add`, `delete`, `rename` and `move` (`{ type: "move", name, dir }`), by
    **name**, never by index. Unknown names change nothing. No duplicates.
- Done when unit tests cover: Week 10 after Week 9; the seven topics in ian's report ("Term 2 - Week 2",
  "TERM 2 - SUMMATIVE 1 - EXAM", "Week 5", "Week 4", "Week 5 - Module 5", "Week 8", "Week 7") sort to
  Week 2, 4, 5, 5 - Module 5, 7, 8, then the exam; no name is lost or doubled; the input array is not changed;
  empty and non-string input is safe.

#### T2: Teacher page: automatic order, safe topic saves
- Files: `js/teacher.js` (`openSection`, `saveTopics`, `renderTopicsPanel`, `moveTopic`, `deleteTopic`,
  `renameTopic`, `addTopicInline`, the `add-topic-form` handler, `loadAssignments`), `teacher.html` (Topics card),
  `css/style.css` only if needed (read `DESIGN_SYSTEM.md`),
  `tests/e2e/flows.spec.js`.
- Do:
  1. Load `section.autoOrder === true` into `state.autoOrder`. Missing means off.
  2. Topics card: a checkbox "Sort by week and day automatically", shown only to ian (see Approved decisions).
     It writes only `sections/{id}.autoOrder`.
  3. When on: list topics with `sortTopics`, hide the up and down arrows, keep Rename and remove, and explain in one line.
  4. When on: `loadAssignments` orders the topic groups with `sortTopics` instead of newest first. The group that
     holds the newest post opens by default, not the first group. ian's saved open and closed groups still win.
  5. `saveTopics` stops writing the whole array from memory. Use `runTransaction`: read the section, apply one
     `applyTopicOp`, write `topics`, then update `state.topics` from the result. On failure, show a message and
     redraw the stored list.
- Keep: with `autoOrder` off, everything on the page looks and works as before. Quizzes keep their own group.
- Done when:
  - e2e: with the box ticked, posts under "Week 2 Day 1", "Week 10", "Week 1 Day 3", added in that order, show as
    Week 1 Day 3, Week 2 Day 1, Week 10.
  - e2e: a topic added by another writer after the page opened is still there after ian adds or renames a topic.
  - e2e: a granted teacher and the second super admin do not see the checkbox, and neither does ian while viewing
    another teacher.
  - e2e: unticking the box brings back the previous order.
  - The number of posts before and after is the same. Existing e2e flows pass.

#### T3: Learner page: Week > Day outline
- Files: `js/student.js` (where `topicOrderBySubject` is built, `renderOutline`, the outline search near
  `.outline-lesson`), `css/style.css` only if needed, `tests/e2e/flows.spec.js`.
- Do:
  1. While reading the section docs already loaded there, find the subjects where **every** shown section has
     `autoOrder === true`. No new read. The page groups by subject **name**, so another teacher's class with the same
     name must keep both in the old order.
  2. For those subjects, order with `weekGroups` and draw Week as one collapsible level: topics without a day first,
     then its days. If a week has one topic and no day, draw it once, not a week inside a week.
  3. `navOrder` (Previous and Next) must follow the drawn order.
  4. Open every week that has: work returned for revision, or unsubmitted work that is not past due, or an unread
     material. If there is none, open the last week. Other weeks start closed. Do not reuse `hasOpenWork`: it counts
     returned work as finished.
     `renderOutline` redraws on every live update, so weeks the learner opened or closed must stay that way.
  5. Search must open and show a closed week that has a match, and restore it when the search is cleared.
- Keep: `.outline-item`, `data-jump` and `data-title` stay as they are. Escape every teacher-typed name with `esc()`.
  Subjects without `autoOrder` give the same HTML as before.
- Done when:
  - e2e at 375 px and desktop: the three posts from T2 show in the right order, and Next goes from Week 1 Day 3 to
    Week 2 Day 1.
  - e2e: search finds an item in a closed week.
  - e2e: a class without `autoOrder` shows the same outline order as before.
  - e2e: old missing Week 2 work that is past due does not hide this week; a week with returned work starts open; a week
    the learner opened stays open when new work arrives live.
  - e2e: two classes with the same subject name, only one with `autoOrder`, keep the old order.
  - No sideways scroll at 375 px. The diff adds no `getDoc`, `getDocs`, `getCountFromServer` or `onSnapshot` call
    (`npm run budget` cannot prove this: it only multiplies fixed numbers).

#### T4: Agent posts register their topic
- Files: `tools/lms-agent/post-material.mjs`, `tests/agent/agent.test.js`,
  `.claude/Skills/lms-module-publisher/SKILL.md` (step 7: `--lesson "Week N Day M"`, topic text goes in the title).
- First: merge T0's tested branch `feature/agent-answer-key` into this branch. The answer key code this ticket follows
  exists only there.
- Do: when `lesson` is not empty, add it to `sections/{id}.topics` with `FieldValue.arrayUnion` after the post is
  created and before `touchSection`. A dry run says which topic it would add and writes nothing. If only the topic
  update fails, say that the post was made and must not be posted again, as the answer key failure already does.
- Done when agent tests show: a new topic is added once; an existing topic is not doubled; other topics keep their
  order; an empty lesson changes nothing; a dry run writes nothing; another teacher's section is refused.

#### T5: Notes and version bump
- `docs/design-notes/terms-layout-notifications.md`: note for `autoOrder`, who sees it, how to turn it off.
  `docs/design-notes/agents.md`: topic registration. `.claude/Skills/student-lms/SKILL.md`: the new field and file.
- `node scripts/bump-version.mjs` for every changed css and js file, with a `?v=` on both `topic-order.js` imports.
- Done when: `npm test`, `npm run e2e`, `npm run e2e:flows` and `npm run test:agent` all pass, and every changed
  asset has a new `?v=`.

#### T6: Check
- `slop-critic` on the branch, then `app-auditor` quick on localhost with emulator data. Not by whoever built it.
- Includes: brief Part 1 "Done when" list, keyboard use of the new week level, light and dark, 375 px and 1280 px,
  and a section with old mixed topic names.
- Write `docs/test-report.md`. Failures become tickets. Then report to ian and **stop before pushing**.

### Release of Part 1 (each line needs ian's OK)
1. T0's pull request: 4 green checks, merge.
2. The Part 1 branch (`claude/lesson-planner-part-1-87fb2b`): pull request, 4 green checks, merge. Vercel then puts it live.
3. ian ticks the box in Test Section, checks both pages, then Grade 10 CSS.
4. To undo: untick the box. No data was changed. If the page itself breaks, revert the merge.

## Later runs (write full tickets when the run starts, from `docs/spec.md`)
| Run | Tickets | Needs from ian first | Gate |
|---|---|---|---|
| 2a Day cards | rules for all four new collections; `js/lesson-plan.js` dates; planner screen; "Plan day" on the post form and `--plan-day` in `post-material.mjs` | CSS weekdays, Term 3 and Christmas dates | Rules tests refuse a learner, another teacher and the second super admin; Send can be cancelled until the helper starts; rules deployed before the page code |
| 2b Helper and BOW | agent setup repair; helper core with a fake Claude; `.docx` reader; `splitBow` | CSS Budget of Work, `rclone` and Google sign-in | A crash test at every step; a real-Claude test with a hidden instruction |
| 3 Create module | JSON to module files; private job folder and fingerprints; `.create()` with the job id; preview and Send; Copy message and Open chat | CSS chat name and link; decision on automatic chat sending | Double Send gives one post; no key text in the preview or the learner files; ian tries it in Test Section |
| 4 Check all | section filter (reuse open PR 105); one learner per run; review table; publisher changes; undo job | - | Undo covers every row after a crash and retry; changed work is never scored; Publish is refused when the table changed on another screen |

## Now
- Last updated: 2026-12-29
- Part 1 is built, reviewed and audited. Committed locally only: **not pushed, not merged, not deployed.**
- Branches: `feature/agent-answer-key` (T0, its own pull request) and `claude/lesson-planner-part-1-87fb2b`
  (T1 to T6; it also contains T0). `feature/lesson-planner` still holds only the plan.
- Test status on the final code: `npm test` 448, `test:agent` 80, `test:rules` 151, `e2e` 10, `e2e:flows` 46,
  all passed. On the T0 branch alone: `npm test` 415, `test:agent` 73.
- Reports: `docs/test-report.md` (top section). No `firestore.rules` change.
- T0 changes only agent tools, their tests, the two agent skills, `.gitignore` and `.vercelignore`
  (`git diff origin/main --name-only` on that branch). No keys or learner names found in its commits.
  Its 11 older commits carry a personal email as author, as most of the history on `main` already does.
- Watch a walkthrough with made-up data (PowerShell, this worktree, Java 17 on PATH, a free `PW_PORT`):
  `npx firebase emulators:exec --only "auth,firestore" --project demo-lms-e2e "npx playwright test -c playwright.flows.config.js -g outline --headed"`
  Do not preview on localhost without `?emu=1`: that reads and writes the live database.

### Known limits of Part 1
- The term in a topic name is ignored: in a class that mixes terms, "Week 2" of both terms share one week.
- A learner page that is already open shows the new order after a reload.
- In a class without automatic order, a topic added by the agent is listed above older posts whose topics
  were never added to the list.
- Not tried: real phone, Safari, Firefox, screen reader, the live Test Section.

## Next
1. ian approves the release steps under "Release of Part 1", one at a time.
2. Part 2 is a later run. Do not start it from this one.

## Open questions for ian
- Automatic group chat sending: drop it (suggested) or keep it as a later add-on? Does not block Part 1.
- Older: iPhone distribution after testing; should LAC session documents live in this repo?

## Still open from earlier jobs
- Monitoring (PR 120, merged 2026-12-29): run "Uptime check" once with `test_alert` ticked and confirm the email arrives.
- Weekly backup: needs `LMS_ADMIN_KEY` and `LMS_OWNER_EMAIL` set on this computer, one run by hand, then
  `tools/lms-agent/backup-schedule.ps1` from the main checkout. They were not set on 2026-12-29.
- Old worktrees and old open pull requests (30, 31, 38, 39, 105, 111) need a decision.

## Log
<!-- newest first, one or two lines per session -->
- 2026-12-29: Built Part 1 (T0 to T6). Review found 3 bugs and the audit 1, all fixed with tests. Nothing pushed.
- 2026-12-29: Planned Lesson Planner and agent buttons: brief, prototype, spec, tickets for Part 1. Nothing built.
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
