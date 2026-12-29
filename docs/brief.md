# Brief: Lesson Planner and agent buttons

Date: 2026-12-29 · Owner: ian · Status: draft · Size: Large

Items marked **(assumed)** are guesses for ian to confirm or correct.

## Who uses it

| User | What they need |
|---|---|
| ian, on his phone or laptop | Plan by day, see what is late, and make, send and check work with buttons |
| His learners in Grades 10 to 12, mostly on phones (assumed) | An outline in the right order, and tasks they can do with what they have |
| Other teachers on the LMS | No change |

## The problem

Lessons appear in the wrong order on the learners' outline. There are weeks but no days, and nothing shows which lessons are behind the Budget of Work (BOW). To make a module, send it or check submissions, ian has to type commands to the agents on his laptop.

One cause of the wrong order is known. When the agent posts a lesson, it does not add the topic to the section's ordered list, so the post falls below all the listed topics.

## Goal

ian opens a class, sees each day's lesson in order, and taps a button to prepare it or to check submitted work. Nothing reaches learners until he approves it.

## Must-haves

Each part gets its own branch and pull request, and is useful without the parts after it.

### Part 1. Timeline fix

- Topics are arranged Term, then Week, then Day. Week 10 comes after Week 9, not after Week 1.
- Posts made by the agent land in the right place, the same as posts made by hand.
- The new order is turned on per section, and only ian's sections use it at first (assumed).

**Done when**
- [ ] In Test Section, posts for Week 2 Day 1, Week 10 and Week 1 Day 3, added in that order, show as Week 1 Day 3, Week 2 Day 1, Week 10 on both the teacher and learner pages.
- [ ] A post sent by the agent appears under its own week and day without manual sorting.
- [ ] The number of posts and submissions in the section is the same before and after.
- [ ] A section owned by another teacher looks the same as before.

### Part 2. Budget of Work day cards

- ian uploads a BOW (.docx) or adds rows by hand. The agent proposes how to split each week into days, and he edits the split before saving.
- Each saved card shows the week and day, topic, competency and date. Saving cards does not create modules.
- A card is **behind** when its date has passed and nothing is posted for it. ian can also mark a day "Taught", since not every lesson needs a post (assumed).
- A "No class" button moves the remaining days when classes are suspended.

**Done when**
- [ ] The Java Term 2 BOW becomes a proposed day list, with every topic present and the day counts matching the file.
- [ ] Rows typed by hand give the same kind of cards, even with the laptop off.
- [ ] Anything the agent could not read is left blank and marked, not guessed.
- [ ] A past card with no post shows "Behind", and the class shows how many days it is behind.
- [ ] Learners cannot see the plan cards.

### Part 3. Create module button

- On a day card, ian picks Module, Written Work or Performance Task, then enters the points and due date if it will be submitted. The agent makes that one item for that day only.
- Performance Tasks are individual and practical, with a rubric. He picks a type: phone or paper only, computer lab, real-life community task, or short video or demo.
- He sees a preview: files, title, section, points, due date, group chat name and the exact message. One **Send** posts to the LMS and to that section's Messenger group chat.
- He can cancel, or ask for a new version with a short note (assumed).

**Done when**
- [ ] From his phone, ian creates and sends a Week 1 Day 3 module to Test Section without typing a command.
- [ ] Before Send, learners see nothing and no message goes out.
- [ ] Each Performance Task type gives a task one learner can finish alone, with a rubric whose points add up to the total.
- [ ] Tapping Create or Send twice gives one item, one LMS post and one chat message.
- [ ] If the Messenger step fails, the LMS post stays, and ian gets "Copy message" and "Open chat" buttons.

### Part 4. Check all button

- One button checks all pending work under the existing auto-grader rules, unchanged: about 80% or more done gets full points, less gets partial points, and unclear work is skipped, never scored 0.
- ian sees the review table in the LMS, can correct a row, then taps **Publish**.

**Done when**
- [ ] In Test Section, a complete, a half-done and an unreadable worksheet come back as full, partial and skipped.
- [ ] No learner sees a score before Publish.
- [ ] Work resubmitted after the check is not published with the old score.
- [ ] Publish tapped twice does not change or repeat a result, and the run can still be undone.
- [ ] If the review is more than 24 hours old, the page asks for a fresh check. This is an existing safety rule.

## How it behaves

**Suspended classes.** ian marks the date as "No class". That lesson and the later unposted ones move to the next class days, and he sees the new dates before saving. The label stays the same, so Week 3 Day 2 is still Week 3 Day 2 on its new date. If the suspended lesson was already posted, its planned date still moves with the rest. Posts already sent keep their due dates, and the page lists them so he can change them himself. If lessons no longer fit in the term, the page says how many.

**Old topics.** Nothing is renamed, merged or deleted. "Week 5" and "Week 5 - Module 5" both appear under Week 5, before its days, in their current order. The term comes from the class's subject. Names without a week number keep their current order after the weeks, and posts without a topic stay under General (assumed).

**Job states ian sees**

| State | Meaning |
|---|---|
| Waiting | In line. If the laptop is off, it says "Laptop offline" and when it was last seen |
| Working | The agent is making the item or checking work |
| Ready for review | Waiting for his Send or Publish |
| Sending / Publishing | Approved and in progress |
| Done | Finished, with a link to the result |
| Done, chat not sent | On the LMS, but he must paste the chat message himself |
| Needs you | Stopped, with a plain reason such as "Claude limit reached" or "Missing term date" |
| Cancelled | Stopped by ian before approval |

**Other teachers.** They do not see the planner, the buttons or the jobs, and their sections keep their present order. ian's buttons are also hidden when he is viewing another teacher's account (assumed).

## Not in this version

- Making a whole week or term of modules at once
- Automatic sending, checking or publishing without ian's approval
- Running while the laptop is off, or through a paid service
- The planner for other teachers
- Group Performance Tasks
- New grading rules, or automatic scoring of videos and live demos

**Later:** PDF and Excel BOW files, one card sent to several sections, a plan copied to the next school year, reminders for late lessons.

## Limits

- Free only. No Firebase Storage, Cloud Functions or paid service. The daily free read limit still has to cover normal class use, so job checking must stay light.
- The site is live. Existing topics, posts, submissions and links must keep working with no data clean-up.
- Answer keys never go to the LMS database, the preview, the chat or any learner. ian opens the key from his private Drive or laptop.
- The job list holds only what a job needs. Learner photos and work are not copied into it.
- Only ian's signed-in account can start or approve a job, and only from a fixed list of job types. The database rules must enforce this, not just hidden buttons.
- Test Section first, then Grade 10 CSS. Merging, deploying and any database rule change need ian's go-ahead.

## Risks

| Risk | What we do |
|---|---|
| Sending to Messenger from a background helper is unproven | Test it early in Part 3. The fallback is copy message and open chat |
| Laptop is off or offline | The job waits and the page says so |
| Claude limit runs out mid-job | The job stops at "Needs you". Continuing must not repeat a post, message or score |
| Double taps or a restarted helper | One approval gives one result. If it is unclear whether a chat message went out, ian checks the chat and nothing is resent automatically |
| Wrong BOW reading or day split | ian edits and saves the plan himself |
| Agent setup is broken on this Windows account | The settings are missing and the Drive upload tool (rclone) was not found. Repair and test both before any job runs |

## Needed from ian

| Item | Needed for |
|---|---|
| Grade 10 CSS Budget of Work (only Java Term 2 and .NET Term 1 were found) | Part 2 |
| Days of the week the CSS class meets | Part 2 |
| Term 3 start and Christmas break dates (blank in the calendar file) | Part 2 |
| CSS group chat name and link (only UCSP STEM 12 is linked now) | Part 3 |
| Google sign-in on the laptop, if asked | Setup repair |

## Success measures

After two weeks of use with Grade 10 CSS (targets assumed):
- Every CSS post is in the correct week and day without manual sorting.
- ian can tell how many days behind he is within 10 seconds of opening the class.
- He makes, sends and checks work without typing an agent command.
- There are no double posts, no double messages, no exposed answer keys and no scores published without his approval.

## Decisions (1 to 5: Claude chose the suggested default, ian can change any; 6: ian)

| # | Topic | Decision |
|---|---|---|
| 1 | Agent day split needs the job queue | Queue, laptop helper and setup repair move into Part 2, with one job type, "Split my BOW". Rows added by hand work without it |
| 2 | Performance Tasks in Check all | The current rule stays. Work it cannot judge, such as a video or demo, stays pending for ian |
| 3 | Week label after a suspension | The BOW week and day on the card |
| 4 | Where CSS starts | The Term 3 section if it exists when Part 2 is ready, otherwise the present one |
| 5 | Sections per plan | One section per plan for now |
| 6 | Review table storage (approved by ian, 2026-12-29) | Learner names, scores and feedback may be kept in the LMS database until he publishes. Readable only by ian, removed after publishing or cancelling, with no photos or answer details |
