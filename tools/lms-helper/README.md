# Laptop helper

Runs on ian's own laptop. It picks up requests made in the Lesson Planner and does them with the Claude plan
signed in on that laptop. It does two things: split an uploaded Budget of Work into class days, and make one
module, written work or performance task for a day card.

The page works without it: it says "Laptop offline", and typed rows keep working.

## Set up (the owner does this himself)
1. `npm ci` in the permanent copy of the repo.
2. `npm run helper:doctor` says what is missing. Set each name as a user environment variable:
   `LMS_OWNER_EMAIL`, `LMS_ADMIN_KEY` (path to the service account file, outside the project),
   `LMS_HELPER_DIR` and `LMS_PRIVATE_DIR` (two separate folders outside the project).
3. Claude Code installed and signed in once. For Create: `rclone` with its Google Drive remote, Microsoft Word
   (for the PDF), `LMS_MODULE_APP` set to the ModuleGenerator app folder after `npm ci` in it, and
   `LMS_PRIVATE_DIR/helper-settings.json` (copy `helper-settings.example.json`). Group chat links go only in
   that file, never in the repository.
   To have modules written by the module app's own generator (free Groq and Gemini keys) instead of Claude,
   put the keys under `moduleWriter` in that same file. Leave them empty, or add `"use": "claude"`, to use Claude.
   Written work, performance tasks, Check all and the day split always use Claude.
4. `npm run helper` to try it. Stop it with Ctrl+C.
5. To start it at sign-in: `powershell -ExecutionPolicy Bypass -File tools\lms-helper\helper-schedule.ps1`.

## What it does and does not do
- Reads only the owner's jobs for the owner's own classes, one at a time.
- Runs Claude with no tools, no MCP, no browser and no keys in its environment.
- Checks every day split against the uploaded file. A topic that is not in the file is left blank.
- Saves nothing to a plan. The owner checks the rows on the page and saves.
- Posts only after Send, and only the preview that was approved. It never sends a chat message.
- Files for a job go to a private Drive folder (`DepEd-AI-System-Private/Jobs/<job id>`). Only the learner
  PDF is copied to the class folder and shared. The `.docx` files and the answer key are never shared.
- Its log holds time, job id, type and state only.

## Tests
`npm run test:agent` uses the emulator and a made-up Claude. `npm run test:claude` makes one real Claude call
with a made-up file that carries a hidden instruction; run it after changing `claude.mjs` or the prompt.

## Check all

Needs nothing new in the settings. Under `LMS_HELPER_DIR` it keeps `checks/<jobId>` (counts and versions, no photos,
removed after publish, cancel or 48 hours) and `undo/<jobId>.jsonl` (keep these: they are the only way to take
scores back). Restart the helper after an update so it picks up the new job types.

`node tests/agent/real-check.manual.mjs` runs the real Claude on four made-up worksheets (uses your plan).
