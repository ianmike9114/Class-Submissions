# Laptop helper

Runs on ian's own laptop. It picks up requests made in the Lesson Planner and does them with the Claude plan
signed in on that laptop. Today it does one thing: split an uploaded Budget of Work into class days.

The page works without it: it says "Laptop offline", and typed rows keep working.

## Set up (the owner does this himself)
1. `npm ci` in the permanent copy of the repo.
2. `npm run helper:doctor` says what is missing. Set each name as a user environment variable:
   `LMS_OWNER_EMAIL`, `LMS_ADMIN_KEY` (path to the service account file, outside the project),
   `LMS_HELPER_DIR` and `LMS_PRIVATE_DIR` (two separate folders outside the project).
3. Claude Code installed and signed in once. `rclone` is for a later run.
4. `npm run helper` to try it. Stop it with Ctrl+C.
5. To start it at sign-in: `powershell -ExecutionPolicy Bypass -File tools\lms-helper\helper-schedule.ps1`.

## What it does and does not do
- Reads only the owner's jobs for the owner's own classes, one at a time.
- Runs Claude with no tools, no MCP, no browser and no keys in its environment.
- Checks every answer against the uploaded file before showing it. A topic that is not in the file is left blank.
- Saves nothing to a plan. The owner checks the rows on the page and saves.
- Its log holds time, job id, type and state only.

## Tests
`npm run test:agent` uses the emulator and a made-up Claude. `npm run test:claude` makes one real Claude call
with a made-up file that carries a hidden instruction; run it after changing `claude.mjs` or the prompt.
