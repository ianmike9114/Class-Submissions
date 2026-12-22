import { describe, it, expect } from "vitest";
import { enrollmentRef, canRemoveSubmission, clockSkewMs } from "../../js/shared.js";

describe("enrollmentRef: name the enrollment only when its id is not sectionId_uid", () => {
  it("adds nothing for the normal id or an unknown enrollment", () => {
    expect(enrollmentRef("sec", "u1", "sec_u1")).toEqual({});
    expect(enrollmentRef("sec", "u1", undefined)).toEqual({});
  });
  it("names an old random-id enrollment", () => {
    expect(enrollmentRef("sec", "u1", "abc123")).toEqual({ enrollmentId: "abc123" });
  });
});

describe("canRemoveSubmission", () => {
  it("allows fresh pending work", () => {
    expect(canRemoveSubmission({ status: "pending" })).toBe(true);
    expect(canRemoveSubmission({ status: "pending", returnCount: 0 })).toBe(true);
  });
  it("keeps returned or graded work", () => {
    expect(canRemoveSubmission({ status: "returned" })).toBe(false);
    expect(canRemoveSubmission({ status: "pending", returnCount: 1 })).toBe(false);
    expect(canRemoveSubmission({ status: "pending", finalGrade: { score: 0 } })).toBe(false);
  });
});

describe("clockSkewMs: how far the phone clock is from the server's Date header", () => {
  const server = Date.parse("Wed, 23 Dec 2026 01:00:00 GMT");
  it("corrects a wrong phone clock", () => {
    expect(clockSkewMs("Wed, 23 Dec 2026 01:00:00 GMT", server - 7200000)).toBe(7200000);
    expect(clockSkewMs("Wed, 23 Dec 2026 01:00:00 GMT", server + 7200000)).toBe(-7200000);
  });
  it("ignores small differences and a missing header", () => {
    expect(clockSkewMs("Wed, 23 Dec 2026 01:00:00 GMT", server + 5000)).toBe(0);
    expect(clockSkewMs(null, server)).toBe(0);
    expect(clockSkewMs("nonsense", server)).toBe(0);
  });
});
