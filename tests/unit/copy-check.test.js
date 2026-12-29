import { describe, it, expect } from "vitest";
import { findFlags, photoHash } from "../../tools/lms-agent/copy-check.mjs";

const item = (submissionId, studentUID, hashes, pulled = true) => ({ submissionId, studentUID, hashes, pulled });
const types = (flags) => flags.map((f) => `${f.type}:${f.submissionIds.join("+")}`).sort();

describe("copy check", () => {
  it("hashes bytes with sha256", () => {
    expect(photoHash(Buffer.from("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("flags the same photo from different students", () => {
    expect(types(findFlags([item("a", "u1", ["x", "y"]), item("b", "u2", ["x"]), item("c", "u3", ["z"])]))).toEqual(["same-photo-different-students:a+b"]);
  });
  it("flags one student submitting twice, and a photo used twice inside one submission", () => {
    expect(types(findFlags([item("a", "u1", ["p"]), item("b", "u1", ["q"]), item("c", "u2", ["r", "r"])]))).toEqual([
      "photo-reused-in-submission:c", "student-submitted-twice:a+b",
    ]);
  });
  it("ignores matches that involve no pulled submission", () => {
    expect(findFlags([item("a", "u1", ["x"], false), item("b", "u2", ["x"], false), item("c", "u3", ["z", "z"], false)])).toEqual([]);
    expect(findFlags([item("a", "u1", ["x"], false), item("b", "u2", ["x"])])).toHaveLength(1);
  });
});
