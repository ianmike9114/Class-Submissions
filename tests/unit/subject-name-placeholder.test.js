// The grade has its own "Grade level" select, so an example that includes it
// makes the subject list show the grade twice.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../../teacher.html", import.meta.url), "utf8");

describe("Add subject form", () => {
  it("subject name example does not include a grade level", () => {
    const tag = html.match(/<input[^>]*id="subject-name"[^>]*>/)[0];
    const placeholder = tag.match(/\splaceholder="([^"]*)"/)[1];
    expect(placeholder).not.toMatch(/\bgrade\s*\d+/i);
  });
});
