// The teacher must not grade a version of the work they have not seen, or be
// told to check the connection when the student simply removed it.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../js/teacher.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function lift(getDoc) {
  const m = src.match(/async function staleReviewReason\([\s\S]*?\n}\n/);
  return new Function("getDoc", `${m[0]}; return staleReviewReason;`)(getDoc);
}
const found = (data) => async () => ({ exists: () => !!data, data: () => data });

describe("staleReviewReason", () => {
  it("is empty while the work is the one that was opened", async () => {
    expect(await lift(found({ submittedAt: 5 }))("ref", { submittedAt: 5 })).toBe("");
  });
  it("says so when the student changed the work", async () => {
    expect(await lift(found({ submittedAt: 9 }))("ref", { submittedAt: 5 })).toMatch(/changed/);
  });
  it("says so when the submission was removed (the rules answer permission-denied)", async () => {
    const denied = async () => { throw Object.assign(new Error("x"), { code: "permission-denied" }); };
    expect(await lift(denied)("ref", { submittedAt: 5 })).toMatch(/removed/);
    expect(await lift(found(null))("ref", { submittedAt: 5 })).toMatch(/removed/);
  });
  it("lets a real connection error through", async () => {
    const down = async () => { throw Object.assign(new Error("offline"), { code: "unavailable" }); };
    await expect(lift(down)("ref", {})).rejects.toThrow("offline");
  });
  it("is checked before both Publish and Return write", () => {
    expect(src.match(/await staleReviewReason\(ref, s\)/g)?.length).toBe(2);
  });
});
