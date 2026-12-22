import { describe, it, expect } from "vitest";
import { rosterNames, rosterEntries, mergeSection, quizCount, publicAssignment, pickNames, attemptRunning } from "../../js/private-data.js";
import { writeCache, readCache, dropOldAssignmentCaches, clearAllCaches } from "../../js/assignment-cache.js";

const roster = [{ name: "PEDRO PENDUKO", gender: "Male" }, { name: "MARIA MAKILING", gender: "Female" }];

describe("class list helpers", () => {
  it("names only, from both list shapes", () => {
    expect(rosterNames(roster)).toEqual(["PEDRO PENDUKO", "MARIA MAKILING"]);
    expect(rosterNames(["PEDRO PENDUKO"])).toEqual(["PEDRO PENDUKO"]);
    expect(rosterNames(undefined)).toEqual([]);
  });
  it("upper-cases entries and fills a missing gender", () => {
    expect(rosterEntries(["pedro penduko"])).toEqual([{ name: "PEDRO PENDUKO", gender: "" }]);
    expect(rosterEntries([{ name: "maria makiling", gender: "Female" }])).toEqual([{ name: "MARIA MAKILING", gender: "Female" }]);
  });
  it("prefers the private record and falls back to the old fields", () => {
    const old = { sectionName: "A", joinCode: "OLD123", roster: ["X"] };
    expect(mergeSection(old, null)).toEqual(old);
    expect(mergeSection(old, { joinCode: "NEW123", roster: [] })).toEqual({ sectionName: "A", joinCode: "NEW123", roster: [] });
    expect(mergeSection({ sectionName: "A" }, null)).toEqual({ sectionName: "A", joinCode: "", roster: [] });
  });
  it("picker names come from the code pointer, else the old list", () => {
    expect(pickNames({ names: ["A B"] }, { roster: ["X"] })).toEqual(["A B"]);
    expect(pickNames({ names: [] }, { roster: ["X"] })).toEqual([]);
    expect(pickNames({}, { roster: roster })).toEqual(["PEDRO PENDUKO", "MARIA MAKILING"]);
    expect(pickNames(undefined, {})).toEqual([]);
  });
});

describe("quiz helpers", () => {
  const a = { title: "Q", quiz: { secondsPerItem: 30, drawCount: 5, questions: [{ id: "a" }, { id: "b" }] } };
  it("counts items before and after the move", () => {
    expect(quizCount(a)).toBe(2);
    expect(quizCount({ quiz: { questionCount: 7 } })).toBe(7);
    expect(quizCount({})).toBe(0);
  });
  it("removes questions and keeps the count", () => {
    expect(publicAssignment(a)).toEqual({ title: "Q", quiz: { secondsPerItem: 30, drawCount: 5, questionCount: 2 } });
    expect(a.quiz.questions).toHaveLength(2);
    const plain = { title: "P" };
    expect(publicAssignment(plain)).toBe(plain);
  });
  it("tells a running attempt from a finished or expired one", () => {
    const quiz = { secondsPerItem: 60, questionCount: 10, drawCount: 5 };
    const now = 10_000_000;
    expect(attemptRunning(now - 60_000, quiz, now)).toBe(true);
    expect(attemptRunning(now - 3_600_000, quiz, now)).toBe(false);
  });
});

describe("cached assignment lists hold no quiz questions", () => {
  const store = () => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k),
      key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; },
    };
  };
  it("strips questions on write", () => {
    const s = store();
    writeCache("u1", { sec: { v: 1, at: 1, docs: [{ id: "q", data: { quiz: { questions: [{ prompt: "SECRET" }] } } }] } }, s);
    expect(JSON.stringify(readCache("u1", s))).not.toContain("SECRET");
    expect(readCache("u1", s).sec.docs[0].data.quiz.questionCount).toBe(1);
  });
  it("drops caches written by earlier pages, for every account on the device", () => {
    const s = store();
    s.setItem("lms.asgCache.u1", "old");
    s.setItem("lms.asgCache.u2", "old");
    s.setItem("lms.subCache.u1", "keep");
    writeCache("u1", { sec: { docs: [] } }, s);
    dropOldAssignmentCaches(s);
    expect(s.getItem("lms.asgCache.u1")).toBeNull();
    expect(s.getItem("lms.asgCache.u2")).toBeNull();
    expect(s.getItem("lms.subCache.u1")).toBe("keep");
    expect(readCache("u1", s)).toEqual({ sec: { docs: [] } });
    clearAllCaches(s);
    expect(s.length).toBe(0);
  });
});
