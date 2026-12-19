# LMS Roadmap (2026-12-19)

Replaces the August 2026 review. Since then the app gained tests (unit, rules,
e2e, flows, prod smoke), the PWA shell, offline submit, quizzes with
anti-cheat, Code Lab, and the publisher/auto-grader agents.

Each phase is its own plan → build → test cycle: plan on Opus/Fable in Plan
mode, `/handoff` writes `docs/handoff.md`, a fresh Sonnet 5.5 session builds,
each phase ends in its own PR for the teacher's OK. Nothing deploys or merges
unattended.

**Constraints that apply to every phase** (see `CLAUDE.md`): zero cost (no
Firebase Storage, no Cloud Functions), live production data (additive,
backward-compatible changes only), never download whole `submissions` to count
or search, bump `?v=` on every changed file, and a `firestore.rules` change must
be deployed (`firebase deploy --only firestore:rules`) before the code that
needs it goes live.

## Phase A: Safety net

| # | Item | Notes | Rules change |
|---|---|---|---|
| 1 | Weekly grade backup | Local admin script (next to `tools/lms-agent/`) exports scores to `.csv` / a Google Sheet. Firestore is currently the only copy of every score. | No |
| 2 | Error inbox | `window.onerror` + unhandled rejections write a small doc to an owner-scoped `clientErrors` collection; the teacher sees a list. Rate-limit per session, no personal data beyond uid. | Yes |

## Phase B: Quiz integrity + insight

| # | Item | Notes | Rules change |
|---|---|---|---|
| 3 | iPhone quiz hardening | Breach counts live only in `localStorage` until submit (`js/student.js` `recordBreach()` / `persist()`). Write breaches to the server as they happen so a reload or private tab can't wipe them. Start from the quiz brainstorm done in the main session. iPhone still can't block or detect screenshots. | Likely |
| 4 | Quiz item analysis | Per question: % correct and how often each wrong choice was picked; flags weak items. Reads existing `quizAnswers` / `quizServed`. | No |

## Phase C: Teacher views

| # | Item | Notes | Rules change |
|---|---|---|---|
| 5 | Learner progress page | One page per student: missing work, scores, trend. For parent conferences and at-risk checks. | No |
| 10 | Analytics dashboard | Submission rate per section over time; reuses the Records grid data and the read-budget caches (`docs/design-notes/read-budget-caching.md`). | No |

## Phase D: Communication + polish

| # | Item | Notes | Rules change |
|---|---|---|---|
| 8 | Announcements + due-date reminders | On the student home page; no push service. | Yes |
| 9 | Accessibility pass | Contrast, text size, `aria-label` coverage, keyboard use. Runs last so it covers every new screen. | No |

## Not planned (deliberate)

Weighted or transmuted grades, Class Record `.xlsx` export, roster CSV import,
a visible join-code box, anything needing Firebase Storage or Cloud Functions,
an iOS app, and a parent summary or parent view (dropped 2026-12-19). Build only if the teacher asks.
