# Monitoring

Two separate things watch the live app. Neither needs a secret, a server or the Blaze plan.

## Uptime check (`scripts/uptime-check.mjs`, `.github/workflows/uptime.yml`)

Runs every 15 minutes on GitHub Actions, from `main` only. Read-only, signed out.

| Check | Healthy | Failure message |
|---|---|---|
| LMS site | HTTP 200 and "Class Submissions" | page answered HTTP n / words missing / could not connect |
| Graduate tracer site | HTTP 200 and "Graduate Tracer System" | same |
| Attendance site | HTTP 200 and "Attendance" | same |
| LMS database (one Firestore GET) | HTTP 403 `PERMISSION_DENIED` | 429: daily free limit or too many requests; 200 or 404: unexpected answer; other: not answering |

A signed-out read should be refused. If the database check reports an unexpected answer (HTTP 200
or 404), check the rules that are deployed in the Firebase console.

Each check gets 3 attempts, 20 s apart, 15 s timeout each.

### Alerts

- One GitHub issue, `[uptime] Live site alert`, assigned to and mentioning the repository owner.
- While it is open: a comment only when the set of failing checks changes (a new reason for the
  same check adds no comment). All passing: a "recovered" comment, then it is closed.
- Only issues opened by `github-actions[bot]` count. Closing the alert by hand while something is
  still failing opens a new one at the next run.
- If the alert cannot be written, the job fails and GitHub emails about the failed run.

### Send a test alert

GitHub, Actions, "Uptime check", Run workflow, tick `test_alert`. It opens a `[uptime TEST]` issue
and closes it at once. Check that the email arrives. Locally, `node scripts/uptime-check.mjs` runs
the checks only and writes nothing to GitHub.

## Failed dashboard loads (Error inbox)

Recorded in teacher.html Settings, Error inbox: a student or teacher dashboard that fails to load
(first load or "Try again"), a failed header Refresh, a failed teacher Home button, and "Could not
load your account".

**Not covered:** a failed submit, save, delete, join or other action inside the page shows its own
message and is not recorded; neither is a view that fails when opened by clicking it, unless nothing
catches the error. Details: `security.md`, "Error inbox".

## Limits

- GitHub schedules can start late or be skipped. "Every 15 minutes" is not a guarantee.
- GitHub switches off schedules in a public repository after 60 days without repository activity.
  Re-enable the workflow in the Actions tab.
- Alert emails depend on the owner's GitHub notification settings.
- It is **not confirmed** that a signed-out, denied read returns 429 when the daily quota is used
  up. The Error inbox record (`resource-exhausted`) is the reliable sign of that. An Error inbox
  report that cannot be saved waits in that browser, so it can arrive hours later.
- The site checks only prove the page is served, not that sign-in or saving works.
- A check that goes up and down opens and closes an issue each time.
- Issues in this public repository are visible to anyone.
- The Error inbox itself sends no email.
