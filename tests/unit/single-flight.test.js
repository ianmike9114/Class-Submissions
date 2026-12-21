import { describe, it, expect } from "vitest";
import { singleFlight } from "../../js/shared.js";

describe("singleFlight", () => {
  it("ignores a second call while the first is still running", async () => {
    let runs = 0;
    let release;
    const gate = new Promise((r) => (release = r));
    const guarded = singleFlight(async () => { runs++; await gate; });
    const a = guarded();
    const b = guarded();
    release();
    await Promise.all([a, b]);
    expect(runs).toBe(1);
  });
  it("allows another call after the first finishes, even if it threw", async () => {
    let runs = 0;
    const guarded = singleFlight(async () => { runs++; if (runs === 1) throw new Error("x"); });
    await expect(guarded()).rejects.toThrow("x");
    await guarded();
    expect(runs).toBe(2);
  });
});
