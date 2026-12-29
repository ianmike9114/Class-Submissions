import { describe, it, expect } from "vitest";
import { parseTopic, sortTopics, weekGroups, applyTopicOp, byFirstPost } from "../../js/topic-order.js";

describe("parseTopic", () => {
  it.each([
    ["Week 5", 5, null],
    ["week 05 day 3", 5, 3],
    ["WEEK 5 DAY 3", 5, 3],
    ["Term 2 - Week 2", 2, null],
    ["Week 5 - Module 5", 5, null],
    ["Weeks 3-4", 3, null],
    ["Week 10 Day 1: Loops", 10, 1],
    ["Week5 Day2", 5, 2],
  ])("reads %s", (name, week, day) => {
    expect(parseTopic(name)).toEqual({ week, day });
  });

  it.each([["Day 3"], ["TERM 2 - SUMMATIVE 1 - EXAM"], ["General"], ["Midweek 3"], [""], ["   "], [null], [undefined], [5], [{}]])(
    "returns null for %j", (name) => {
      expect(parseTopic(name)).toBeNull();
    });
});

describe("sortTopics", () => {
  it("puts Week 10 after Week 9", () => {
    expect(sortTopics(["Week 10", "Week 9"])).toEqual(["Week 9", "Week 10"]);
  });

  it("sorts the seven mixed topics from the report and leaves the input alone", () => {
    const names = ["Term 2 - Week 2", "TERM 2 - SUMMATIVE 1 - EXAM", "Week 5", "Week 4", "Week 5 - Module 5", "Week 8", "Week 7"];
    const before = names.slice();
    expect(sortTopics(names)).toEqual(["Term 2 - Week 2", "Week 4", "Week 5", "Week 5 - Module 5", "Week 7", "Week 8", "TERM 2 - SUMMATIVE 1 - EXAM"]);
    expect(names).toEqual(before);
  });

  it("orders a week's days after the week itself", () => {
    expect(sortTopics(["Week 2 Day 1", "Week 1 Day 3", "Week 10", "Week 1", "Week 1 Day 1"]))
      .toEqual(["Week 1", "Week 1 Day 1", "Week 1 Day 3", "Week 2 Day 1", "Week 10"]);
  });

  it("breaks ties and orders unnumbered names by the managed list, then input order", () => {
    expect(sortTopics(["Zeta", "Week 3 B", "Alpha", "Week 3 A", "Other"], ["Week 3 A", "Week 3 B", "Alpha", "Zeta"]))
      .toEqual(["Week 3 A", "Week 3 B", "Alpha", "Zeta", "Other"]);
  });

  it("keeps General last and lists every name once", () => {
    expect(sortTopics(["General", "Exam", "Week 1", "Exam", "Week 1"])).toEqual(["Week 1", "Exam", "General"]);
  });

  it("is safe with empty and non-string input", () => {
    expect(sortTopics([])).toEqual([]);
    expect(sortTopics(undefined)).toEqual([]);
    expect(sortTopics(["Week 1", null, "", 4], null)).toEqual(["Week 1"]);
  });
});

describe("weekGroups", () => {
  it("groups by week with the rest in a week: null group at the end", () => {
    expect(weekGroups(["General", "Week 2 Day 1", "Exam", "Week 1 Day 3", "Week 2"])).toEqual([
      { week: 1, topics: [{ name: "Week 1 Day 3", day: 3 }] },
      { week: 2, topics: [{ name: "Week 2", day: null }, { name: "Week 2 Day 1", day: 1 }] },
      { week: null, topics: [{ name: "Exam", day: null }, { name: "General", day: null }] },
    ]);
  });

  it("is empty for no names", () => {
    expect(weekGroups([])).toEqual([]);
  });
});

describe("applyTopicOp", () => {
  const topics = ["A", "B", "C"];
  const run = (op) => applyTopicOp(topics, op);

  it("adds once", () => {
    expect(run({ type: "add", name: "D" })).toEqual(["A", "B", "C", "D"]);
    expect(run({ type: "add", name: "B" })).toEqual(topics);
    expect(run({ type: "add", name: "" })).toEqual(topics);
  });

  it("deletes by name", () => {
    expect(run({ type: "delete", name: "B" })).toEqual(["A", "C"]);
    expect(run({ type: "delete", name: "Z" })).toEqual(topics);
  });

  it("renames by name and never creates a duplicate", () => {
    expect(run({ type: "rename", name: "B", to: "D" })).toEqual(["A", "D", "C"]);
    expect(run({ type: "rename", name: "B", to: "C" })).toEqual(topics);
    expect(run({ type: "rename", name: "Z", to: "D" })).toEqual(topics);
    expect(run({ type: "rename", name: "B", to: "" })).toEqual(topics);
  });

  it("moves by name and stops at the ends", () => {
    expect(run({ type: "move", name: "B", dir: -1 })).toEqual(["B", "A", "C"]);
    expect(run({ type: "move", name: "B", dir: 1 })).toEqual(["A", "C", "B"]);
    expect(run({ type: "move", name: "A", dir: -1 })).toEqual(topics);
    expect(run({ type: "move", name: "C", dir: 1 })).toEqual(topics);
    expect(run({ type: "move", name: "Z", dir: 1 })).toEqual(topics);
  });

  it("returns a new array and tolerates a missing list", () => {
    expect(run({ type: "nope", name: "A" })).not.toBe(topics);
    expect(applyTopicOp(undefined, { type: "add", name: "A" })).toEqual(["A"]);
    expect(topics).toEqual(["A", "B", "C"]);
  });
});

describe("byFirstPost", () => {
  const map = (o) => new Map(Object.entries(o));
  it("orders lesson names by their oldest post, then by name, whatever the input order", () => {
    const posts = map({ C: [5], B: [9, 1], A: [5] });
    expect(byFirstPost(posts, (n) => n)).toEqual(["B", "A", "C"]);
    expect(byFirstPost(new Map([...posts].reverse()), (n) => n)).toEqual(["B", "A", "C"]);
  });
  it("accepts Firestore timestamps and posts with no date", () => {
    const posts = map({ Late: [{ toMillis: () => 20 }], Undated: [undefined], Early: [10] });
    expect(byFirstPost(posts, (n) => n)).toEqual(["Undated", "Early", "Late"]);
  });
});
