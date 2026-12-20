import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// Data-privacy guard: the bulk-invite placeholder shipped to every teacher's
// browser must use made-up names and example.com addresses, never real learners.
describe("bulk-invite placeholder", () => {
  it("uses only made-up names and example.com emails", () => {
    const src = readFileSync("js/teacher.js", "utf8");
    const m = src.match(/class="bulk-invite-paste"[^>]*placeholder="([^"]*)"/);
    expect(m, "placeholder not found").not.toBeNull();
    const emails = m[1].match(/[\w.+-]+@[\w.-]+/g) || [];
    expect(emails.length).toBeGreaterThan(0);
    for (const e of emails) expect(e).toMatch(/@example\.com$/);
  });
});
