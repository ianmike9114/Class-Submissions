# Lesson Planner

Day cards for the site owner's own classes: what to teach each class day, what is posted and what is late.
Spec: `docs/spec.md`. Prototype: `lesson-planner-prototype/`. Files: `js/planner-ui.js` (card and dialogs),
`js/lesson-plan.js` (dates, Behind, No class; unit tested).

## Who sees it

`isPlannerView()` in `js/teacher.js`: signed in as `ADMIN_EMAIL`, viewing their own classes, on a class they own.
Everyone else never downloads `planner-ui.js` and never reads `lessonPlans`. The rules use the owner's own email,
not `isSuperAdmin()`, because there are two super admins.

## Data

- `lessonPlans/{sectionId}`: `ownerEmail, sectionId, term, schoolYear, termStart, termEnd, classDays, noClass,
  days, updatedAt, rev`. A day is `{id, week, day, topic, competency, date, taught}`. `id` never changes, so a
  moved day keeps its posts. Weekdays: 0 Sunday to 6 Saturday. Dates are `YYYY-MM-DD` text.
- `assignments/{id}.planDay`: the day card a post belongs to. Optional. A post without it counts for a day when
  its topic names the same week **and** day; "Week 5" alone never counts.
- One read when the owner opens a class. Saving is a transaction that needs the stored `rev` to match the page's,
  and the rules require `rev + 1`, so an older tab cannot overwrite a newer save.

## Choices that limit it

- Class days and term dates start blank. Nothing is dated until they are filled in.
- Saving the schedule moves no lesson. "Set dates for lessons without one" fills blanks only.
- A posted or taught day is never rewritten by typed rows.
- Removing a No class date frees it; lessons are not moved back.
- "No class" never changes a post's due date. The dialog lists the ones to check.
- Deleting a class deletes its plan afterwards, outside the class's own batch.

## Job rules (used by later runs)

`agentJobs`, `agentReviews` and `agentStatus` rules ship with 2a. The page may only create a `waiting` job and
make these moves; the laptop helper does the rest with the admin key.

| From | Page may set |
|---|---|
| waiting | cancelled |
| ready | approved, cancelled, done (`splitBow` only) |
| approved | cancelled, only if nothing was sent |
| needs | waiting or cancelled if nothing was sent; approved with the matching preview hash |
| done | `chatSent` only, on `makeItem` |

"Nothing was sent" means neither `sendStartedAt` nor `step` is on the job. The helper must write `sendStartedAt`
in the same write as `approved` to `sending`.

## Release and undo

Deploy the rules first (`firebase deploy --only firestore:rules`; they only add collections), then merge. To undo,
revert the merge; no other data depends on the plan and the rules can stay.

## Upload BOW and the laptop helper (run 2b)
- The browser reads the `.docx` itself (`js/bow-reader.js`) and sends only its text in an `agentJobs` job. The
  file is never uploaded. That text goes to Claude through the laptop; the screen says so before sending.
- `tools/lms-helper/` claims the job, runs Claude with no tools and no keys, and **checks the answer against
  the file**. That check, not the prompt, is the protection: invented weeks are refused and words that are not
  in the file are blanked and marked "Could not read this from the file".
- Nothing is saved to a plan by the helper. ian checks the rows; saving the plan and finishing the job are one
  transaction, so a split cannot be saved twice.
- The Add plan screen listens only while it is open. Typed rows work without the laptop.
- "Offline" means no `agentStatus` write for over 11 minutes (the helper writes every 5).
- Setup and limits: `tools/lms-helper/README.md`.

## Create one item (run 3)
- A day card's **Create** makes a `makeItem` job. `js/planner-item.js` listens only while its dialog is open.
- Claude answers in JSON only, with the full shape given per kind (a loose schema returns empty values).
  `tools/lms-helper/make-item.mjs` checks it with the module app's validators and saves it as `content.json`,
  never as code. The app's own builders make the `.docx` (`render-item.cjs`); `render.js` is not used.
- The learner file is built from a copy with every answer field removed. The key is saved privately under the
  job id, which becomes the post id, so a repeat cannot add a second post.
- Send approves the hash of the preview on screen. The helper then copies the learner PDF to the class
  folder, makes its link and posts. A Send that stops before there is a post goes back to the preview. Once
  there is a post, "Try again" continues and there is no Cancel.
- The chat message is copied and sent by hand. It says to open the LMS and carries no Drive link.
- Limits: no photos; the worksheet is always 50 items (other points only warn); only the PDF reaches learners;
  one card at a time. "New version" makes a fresh item, not an edit of the last one. The app's "What I Know"
  text mentions an Answer Key that learners do not get. A long answer quoted in a lesson paragraph is not
  detected in the learner file.
