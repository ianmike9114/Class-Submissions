import { defineConfig, devices } from "@playwright/test";

// Playwright drives the REAL static pages served exactly as in the repo's
// documented preview, by scripts/test-server.mjs. The smoke specs block
// production Firebase hosts (see tests/e2e/smoke.spec.js) so a test run can
// never read or write real teacher/student data.
//
// Full DOM click-through of the teacher/student dashboards is intentionally
// NOT here yet: the app has no data-testid hooks, so such tests would be
// brittle. The high-value functional/security coverage lives in the
// emulator-backed rules suite (npm run test:rules). Add data-testid hooks +
// flows here incrementally.
// PW_PORT lets a local run avoid a port another preview server already uses.
const PORT = Number(process.env.PW_PORT || 8420);

export default defineConfig({
  testDir: "tests/e2e",
  // flows.spec.js needs the Firebase emulators - run it via
  // `npm run e2e:flows` (playwright.flows.config.js), not the plain smoke run.
  testIgnore: ["**/flows.spec.js", "**/private-data.spec.js", "**/planner.spec.js"],
  timeout: 30000,
  fullyParallel: true,
  // The login smoke loads Google's third-party sign-in widget, which can throw
  // transiently under load; retry once in CI so an external hiccup doesn't fail
  // the build (the assertions themselves are deterministic).
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "list" : [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "on-first-retry",
    // Default: Playwright's bundled Chromium (CI installs it via
    // `npx playwright install chromium`). Set PW_CHANNEL to use an already
    // installed system browser instead (e.g. PW_CHANNEL=msedge or =chrome)
    // when the bundled download is unavailable.
    channel: process.env.PW_CHANNEL || undefined,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    // Mobile viewport - most students are on phones.
    { name: "mobile", use: { ...devices["Pixel 5"] } },
  ],
  webServer: {
    command: `node scripts/test-server.mjs ${PORT}`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
});
