import { describe, it, expect } from "vitest";
import { isHttpUrl } from "../../js/shared.js";

describe("isHttpUrl", () => {
  it("accepts http and https links", () => {
    expect(isHttpUrl("https://docs.google.com/document/d/abc")).toBe(true);
    expect(isHttpUrl("  http://example.com ")).toBe(true);
  });
  it("rejects javascript:, data:, blank and non-strings", () => {
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("data:text/html,x")).toBe(false);
    expect(isHttpUrl("")).toBe(false);
    expect(isHttpUrl(null)).toBe(false);
  });
});
