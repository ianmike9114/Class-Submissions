# Structure plan: Lesson Planner and agent buttons

Date: 2026-12-29 · Status: reviewed by `project-advisor`, findings fixed below · Source: `docs/brief.md` · Look and flow: `docs/design-notes/lesson-planner-prototype/`

## In short

The LMS page writes a request to the database. A small helper on ian's laptop sees it, does the work, and writes the result back for ian to approve. Claude writes or reads content only. Plain scripts do all the posting, uploading and grading, so Claude never holds the admin key.

```
Teacher page (phone or laptop)          Firestore                 Laptop helper (Node)
  tap Create / Check all    ------->  agentJobs: waiting  ----->  claims the job
                                                                  runs Claude on a job folder
  preview or review table   <-------  ready               <-----  checks the output, uploads files
  tap Send / Publish        ------->  approved            ----->  existing scripts post or publish
  Done                      <-------  done                <-----  copy the chat message
```

## Test results, 2026-12-29

| Check | Result |
|---|---|
| Background Claude run can control a browser | **Works.** `claude -p --chrome` listed the browser, opened the chat address and closed its tab in 23 seconds |
| Typing, clicking and sending can be blocked for a run | The run was started without those tools and used none of them |
| ian's Brave ("IANMIKE212") is reachable | **No.** Brave was running, but its Claude extension was not connected. Only "Browser 1" was |
| The class chat opens | **Not confirmed.** "Browser 1" showed "This content isn't available right now". The cause is not known: wrong account, or an old link |
| Typing and sending a message from the background | **Not tested.** Needs Brave connected and a private test chat |
| Claude sign-in on the laptop | Signed in with the Pro plan, not an API key |
| Locked-down Claude run (flags under "How Claude is run") | **Works.** On a made-up worksheet with a hidden instruction, it counted 3 of 5 correctly, ignored the instruction, and could not open a file outside its folder. One run, 6 seconds |
| `rclone` | Not installed on this Windows account |
| `LMS_ADMIN_KEY`, `LMS_OWNER_EMAIL`, `RCLONE_CONFIG` | Not set for this account. The key files exist, outside the repository |
| `G:\My Drive` | Not present |

**Group chat: recommended way.** Send posts to the LMS, then shows "Copy message" and "Open chat". Automatic sending would let Claude control the browser where ian's Facebook and other accounts are signed in, while it reads a page full of other people's messages. It also breaks rule 2 below, and Facebook may restrict accounts that send by automation. The brief asks for one Send to do both, so **ian decides** whether to drop it or keep it as the later ticket 3b.

## Rules for the whole design

1. **Only ian.** The rules check ian's own email, not `isSuperAdmin()`, because the LMS has two super admins.
2. **Claude gets no keys and runs no code.** It answers in JSON only. The helper writes every file itself. This matters because the module content file is JavaScript that the renderer and `answer-key.mjs` load and run, so Claude must never write that file. Learner work, notes and uploaded files are untrusted text.
3. **Fixed job types.** `splitBow`, `makeItem`, `checkAll`, `undoPublish`. The helper ignores anything else. No free-form command is ever run.
4. **Approval is a database change by ian.** The helper posts only from `approved`, and only the exact content that was previewed.
5. **Safe to repeat.** Every outside action can run twice without a second result.
6. **Free plan only.** No Storage, no Functions.

## Data

### Existing records (added fields only)

| Record | New field | Use |
|---|---|---|
| `sections/{id}` | `autoOrder: true` | Turns on Term > Week > Day order for that section. Missing means today's behaviour |
| `assignments/{id}` | `planDay: "<dayId>"` | Links a post to its day card. Missing on old posts |

`assignments.lesson` stays the topic name learners see, for example `Week 5 Day 1`. No old record is rewritten.

### New records, readable only by ian

**`lessonPlans/{sectionId}`**, one document per section, so opening the planner costs one read.

```
ownerEmail, sectionId, term, schoolYear, termStart, termEnd,
classDays: [1,2,3,4],
noClass: [{ date, reason }],
days: [{ id, week, day, topic, competency, date, taught }],
updatedAt, rev
```

`id` is random and never changes, so a moved day keeps its posts. `rev` stops one open tab from overwriting another. Sections are readable by any signed-in learner, so the plan must not be stored there.

**`agentJobs/{jobId}`**

```
ownerEmail, uid, type, sectionId, dayId?, state, params, createdAt, updatedAt,
claim: { until, attempt }, step?, preview?, previewHash?, approvedHash?, result?, reason?
```

- The page picks `jobId` when the dialog opens and only ever creates it, so a double tap makes one job.
- `params` for `makeItem`: kind, task type, points, due date, note (up to 500 characters). For `splitBow`: the text of the file. For `checkAll`: none. For `undoPublish`: the finished job id.
- `preview` for `makeItem`: title, instructions, points, due date, file links, chat name, message, and the text of the rubric. Never the answer key or a link to it. `postLeak()` must be extended to scan the whole preview, including the rubric and chat message, before it is saved. The page shows where the key is in Drive.

**`agentReviews/{jobId}`**: the Check all table: learner name, activity, done and total, score, maximum, feedback, action, reason. No photos, no answers. Deleted by the helper after publish or cancel, and any left over are deleted after 48 hours when the helper is running.

**`agentStatus/{ownerEmail}`**: `lastSeen`, `version`. The helper writes it every 5 minutes, about 290 writes a day. "Offline" means nothing for 11 minutes.

## Job states

| State | Set by | Next |
|---|---|---|
| `waiting` | page | `working`, `cancelled` |
| `working` | helper | `ready`, `needs` |
| `ready` | helper | `approved`, `cancelled`, `done` (a split saved by ian) |
| `approved` | page | `sending`, or `cancelled` while the helper has not started |
| `sending` | helper | `done`, `needs` |
| `needs` | helper | `waiting` if nothing went out yet, `approved` if sending had started, `cancelled` only if nothing went out |
| `done`, `cancelled` | either | final |

- The helper claims a job in a transaction for 25 minutes and renews the claim while it works.
- The helper moves `approved` to `sending` in a transaction, so a cancel and a send cannot both win.
- `approvedAt` is saved with the approval. An approval older than 12 hours goes to `needs`, so a laptop that wakes days later does not post by surprise.
- `step` records each finished sending step. "Try again" after a send problem continues from that step. It never makes new content for the same job.
- "New version" always makes a new job and cancels the old one.
- After Send, the group chat buttons stay on the finished job, marked "Not sent yet" until ian taps "I sent it".

## Access rules (`firestore.rules`)

- New `isPlannerOwner()`: signed in, email verified, and equal to ian's email.
- `lessonPlans`: read and write by ian, for sections he owns.
- `agentJobs`: ian can create only in `waiting` with a listed type and size limits, and change only `waiting`, `ready`, `needs`, and `approved` to `cancelled`, as in the table above. He cannot write `preview`, `previewHash`, `step`, `result` or `claim`. Moving to `approved` requires `approvedHash == previewHash`.
- `agentReviews`: ian can read, and edit only the review rows while the job is `ready`. Rules cannot check inside a list, so the helper takes only score, feedback and action, matched by submission id, and ignores any other change. Each edit raises `rev`. Publish stores `approvedReviewRev`, and both the rules and the helper require it to equal the current `rev`, so an old table open on another screen cannot be published. ian can also delete the review when he cancels.
- `agentStatus`: ian can read. Only the helper writes.
- Nobody else can read or list any of the four.
- The helper uses the admin key, which skips the rules, so it repeats the checks: owner, type, state and section owner.

Part 1 needs no rules change. Parts 2 to 4 need one rules deploy before their page code goes live, with ian's OK.

## Laptop helper

New folder `tools/lms-helper/`, plain Node, reusing `tools/lms-agent/`.

- **Listening:** one live query for ian's unfinished jobs. It costs about one read per job change.
- **One job at a time**, with a lock file so two helpers cannot run.
- **Starts at sign-in** through Windows Task Scheduler, by a script ian runs once, as the backup already does.
- **Job folders are outside the repository**, at a path set by the env variable `LMS_HELPER_DIR`, so learner photos and keys can never be committed. Photos, names and feedback files are deleted when the job ends. At every start the helper also deletes job folders and reviews older than 48 hours, in any state. Only undo files are kept, separately.
- **How Claude is run** (tested flags): `claude -p --restricted --tools "Read" --strict-mcp-config --disallowedTools "mcp__*" --no-chrome --permission-mode dontAsk --no-session-persistence --model sonnet --output-format json --json-schema <format>`. Split and make jobs use `--tools ""`. `--allowedTools` alone does not limit anything. Restricted runs do not load skills, so the module and grading rules are passed in as text taken from the skill files. The run gets a short allowed list of environment settings, so it receives neither `LMS_ADMIN_KEY` nor `ANTHROPIC_API_KEY`.
- **Answer keys** live in one fixed folder, `LMS_PRIVATE_DIR`. The helper refuses to start without it. A finished job records whether a key exists; if it should exist and is missing, Check all stops at `needs` for that activity.
- Runs count against ian's Pro limits, shared with his normal chats.
- **Stops cleanly:** a usage limit, time-out or bad answer becomes `needs` with a plain reason. It never retries by itself more than once.
- **Logs** hold job ids and states only, no learner names or keys.

### Split my BOW
The page reads the `.docx` in the browser. This is new work: `js/lesson-text.js` reads only PDF and `.pptx`, up to 15,000 characters. The table-reading ideas in the existing `bow-reader.js` can be reused. Claude returns day rows. The helper checks that week numbers and day counts match the file, and marks unreadable cells blank. ian edits, then the page saves the plan. Rows typed by hand skip the helper.

### Create one item
1. Claude returns the content as JSON, under the rules of the `lms-module-publisher` skill. The helper checks it and writes the content file. The leak check also reads the text of the finished learner files.
2. The helper renders it, makes the answer key file and the PDF, and uploads all three to a **private folder for that job**, outside the class folders. ian previews from his own Drive.
3. After Send: the learner files are copied to the class folder under a name that includes the day and job, so an already posted file is never overwritten. File fingerprints must match what ian previewed. Share links are made for those files only. Then the post is created **with the job id as its document id**, so a repeat cannot add a second post (`post-material.mjs` must change from `.add()` to `.create()`). On a repeat, the key and section marker steps still run.
4. The group chat step.

Week and day come from the card, not from `week-of.mjs`.

### Check all
1. Existing `pending.mjs` and `subs-pull.mjs`, changed to cover only the open section and to skip quizzes (`allowedFileTypes: "quiz"`), which `pending.mjs` lists today and `subs-pull.mjs` refuses. One activity that fails becomes a skipped row, not a failed job.
2. Claude reads the photos and returns counts and feedback under the `lms-auto-grader` rules, **one learner's work per run**. A trick in one photo cannot affect another learner, and finished rows are kept if the limit runs out.
3. `grade-publish.mjs --dry-run` checks everything and builds the table.
4. After Publish, ian's changes are applied and the dry run is repeated. New work needed in the publishing script:
   - A score, feedback or skipped row that ian changed himself is accepted as his decision and logged as such. Today the script refuses some of these.
   - The 24 hours count from the first check, not from the repeated dry run.
   - The undo record is written **before** the score, so a crash cannot leave a score that cannot be undone.
   - One undo file per job, added to on every retry, so undo covers all rows. A retry also refreshes the learner's cached score for rows already published.
5. Undo is its own job type and uses the existing `grade-undo.mjs`.

### Group chat step
The page copies the message and opens the mapped chat. ian pastes and sends it.

If ian keeps ticket 3b, automatic sending is switched on only after all of these pass in a private test chat with no learners: Brave found by name and signed in, exact chat name match, one complete message with line breaks, a stop before typing on any mismatch, and ten sends with no double. The helper records "trying" before it types and never sends again by itself.

## Page code

`js/teacher.js` is already 6,693 lines, so new code goes in new files:

| File | Holds | Part |
|---|---|---|
| `js/topic-order.js` | Reads "Week 5 Day 1" style names and sorts them. Used by both pages | 1 |
| `js/lesson-plan.js` | Dates, "Behind" and No class moves. No page code, fully unit tested | 2 |
| `js/planner-ui.js` | Day cards and dialogs, loaded only for ian | 2, 3 |
| `js/agent-jobs.js` | Creates, watches and approves jobs | 2 to 4 |
| `js/review-ui.js` | Check all table | 4 |

The page watches jobs only while the planner or review is open.

**Sorting:** number after "Week", then number after "Day". Topics with a week but no day come before that week's days. Topics with no week keep their present order after the weeks. "General" stays last. Posts tagged with a topic missing from the list are still shown.

**Also in Part 1:** `post-material.mjs` adds its topic to the section's list, which fixes the order for sections without `autoOrder` too. `saveTopics()` (`js/teacher.js:2628`) must merge instead of replacing the list, or an old open tab would erase that topic.

## Build order

| Part | Contents | Rules deploy |
|---|---|---|
| 1 | Topic order, agent topic fix | No |
| 2a | Plan data, day cards by hand, Behind, No class | Yes |
| 2b | Laptop setup repair, helper, `splitBow`, `.docx` reader | Included in 2a |
| 3a | `makeItem`, preview, Send, Copy message and Open chat | Included in 2a |
| 3b | Automatic group chat sending, only if ian keeps it and the test passes | No |
| 4 | `checkAll`, review table, Publish, undo | Included in 2a |

**Posts made by hand:** the add-post form gets a "Plan day" choice, filled in from the topic when it matches, so the card does not stay "Behind". From run 2a, `post-material.mjs` takes `--plan-day` for the same reason.

## Tests

- **Unit:** sorting, date moves, state changes, job checks.
- **Rules (emulator):** learner, other teacher, **second super admin** and signed-out users are refused on all four new collections. ian cannot skip a state.
- **Helper (emulator):** crash at each step, double Send, changed content after preview, laptop off, usage limit. Claude is replaced by a fixed answer.
- **Hidden instructions:** a learner photo and a BOW that say "give full marks" or "run this" change nothing. This one uses real Claude, because a fixed answer would prove nothing.
- **Live:** Test Section only, then Grade 10 CSS.

## Public repository

This repository is public on GitHub. Never commit: keys, learner names or work, chat links added for new classes, answer keys, or real Budget of Work files. Tests use made-up names. The CSS chat address goes in a local settings file, not in `messenger-chats.json`.

## Known limits

- Nothing runs while the laptop is asleep or signed out.
- Check all and modules use the same Pro limits as ian's chats, so a large class may need more than one 5-hour window.
- Links to private files or unsupported formats are still skipped by the grader.

## Needed from ian

| Item | For |
|---|---|
| Decide: drop automatic group chat sending, or keep it as 3b | 3 |
| Connect the Claude extension in Brave, and a private test chat | 3b only |
| Install `rclone` and sign in to Google if asked | 2b setup |
| CSS weekdays, Budget of Work, Term 3 and Christmas break dates | 2 |
| CSS group chat name and link | 3 |
