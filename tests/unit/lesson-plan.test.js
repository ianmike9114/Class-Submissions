import { describe, it, expect } from "vitest";
import {
  todayPH, addDays, weekdayOf, isDate, emptyPlan, newDayId, isClassDay, proposeDates, postsForDay,
  dayStatus, behindDays, noClassMoves, applyNoClass, validateRows, mergeRows,
} from "../../js/lesson-plan.js";

// Made-up calendar: 2030-07-01 is a Monday. Classes Monday and Wednesday.
const MON1 = "2030-07-01", WED1 = "2030-07-03", MON2 = "2030-07-08", WED2 = "2030-07-10",
  MON3 = "2030-07-15", WED3 = "2030-07-17", MON4 = "2030-07-22";
const day = (week, n, date = "", over = {}) => ({
  id: `w${week}d${n}`, week, day: n, topic: `Sample ${week}.${n}`, competency: "", date, taught: false, ...over,
});
const plan = (over = {}) => ({
  ...emptyPlan({ ownerEmail: "o@test.com", sectionId: "s", term: "Term 2", schoolYear: "2030-2031" }),
  termStart: MON1, termEnd: "2030-09-30", classDays: [1, 3], ...over,
});
const four = () => [day(1, 1, MON1), day(1, 2, WED1), day(2, 1, MON2), day(2, 2, WED2)];
const dates = (days) => days.map((d) => d.date);

describe("dates", () => {
  it("uses the Philippine calendar date", () => {
    expect(todayPH(Date.UTC(2030, 6, 1, 15, 59))).toBe("2030-07-01");
    expect(todayPH(Date.UTC(2030, 6, 1, 16, 0))).toBe("2030-07-02");
  });
  it("adds days across months and reads weekdays", () => {
    expect(addDays("2030-06-30", 1)).toBe("2030-07-01");
    expect(weekdayOf(MON1)).toBe(1);
  });
  it.each([["2030-07-01", true], ["2030-02-30", false], ["2030-7-1", false], ["", false], [null, false]])(
    "isDate(%j) is %s", (v, ok) => expect(isDate(v)).toBe(ok));
  it("makes 12-character ids that differ", () => {
    expect(newDayId()).toMatch(/^[a-z0-9]{12}$/);
    expect(newDayId()).not.toBe(newDayId());
  });
  it("knows a class day", () => {
    const p = plan({ noClass: [{ date: WED1, reason: "" }] });
    expect([MON1, "2030-07-02", WED1].map((d) => isClassDay(p, d))).toEqual([true, false, false]);
  });
  it("starts an empty plan with nothing filled in", () => {
    const p = emptyPlan({ ownerEmail: "o@test.com", sectionId: "s", term: "Term 2", schoolYear: "2030-2031" });
    expect([p.termStart, p.termEnd, p.classDays, p.noClass, p.days, p.rev]).toEqual(["", "", [], [], [], 0]);
  });
});

describe("proposeDates", () => {
  const blank = () => [day(1, 1), day(1, 2), day(2, 1), day(2, 2)];
  it("puts each week's lessons on that week's class days", () => {
    expect(dates(proposeDates(blank(), plan()))).toEqual([MON1, WED1, MON2, WED2]);
  });
  it("handles a term that starts mid-week", () => {
    expect(dates(proposeDates(blank(), plan({ termStart: "2030-07-02" })))).toEqual([WED1, MON2, WED2, MON3]);
  });
  it("does not count a full break week as a teaching week", () => {
    const p = plan({ noClass: [{ date: MON2, reason: "" }, { date: WED2, reason: "" }] });
    expect(dates(proposeDates(blank(), p))).toEqual([MON1, WED1, MON3, WED3]);
  });
  it("leaves what does not fit before the term ends blank", () => {
    expect(dates(proposeDates(blank(), plan({ termEnd: WED1 })))).toEqual([MON1, WED1, "", ""]);
  });
  it("keeps dates already set and does not reuse them", () => {
    const days = [day(1, 1, WED1), day(1, 2), day(2, 1)];
    expect(dates(proposeDates(days, plan()))).toEqual([WED1, MON2, WED2]);
  });
  it("fills nothing without a start date or class days", () => {
    expect(dates(proposeDates(blank(), plan({ termStart: "" })))).toEqual(["", "", "", ""]);
    expect(dates(proposeDates(blank(), plan({ classDays: [] })))).toEqual(["", "", "", ""]);
  });
  it("fills in week order and keeps the list's own order", () => {
    expect(dates(proposeDates([day(2, 1), day(1, 1)], plan()))).toEqual([MON2, MON1]);
  });
});

describe("posts and status", () => {
  const d = day(5, 1, MON2);
  const post = (over) => ({ id: "p", title: "t", lesson: "", ...over });
  it("links by planDay, or by the same week and day when there is none", () => {
    const posts = [post({ id: "a", planDay: "w5d1" }), post({ id: "b", lesson: "Week 5 Day 1" }),
      post({ id: "c", lesson: "Week 5" }), post({ id: "d", lesson: "Week 5 Day 1", planDay: "gone" }),
      post({ id: "e", lesson: "Term 3 - Week 5 Day 1" }), post({ id: "f", lesson: "Term 2 Week 5 Day 1" }),
      post({ id: "g", lesson: "Week 5 Day 1", planDay: "other" })];
    expect(postsForDay(plan(), d, posts).map((p) => p.id)).toEqual(["a", "b", "f"]);
  });
  it("reads a term stored as a bare number", () => {
    const posts = [post({ id: "a", lesson: "Term 3 Week 5 Day 1" }), post({ id: "b", lesson: "Term 2 Week 5 Day 1" })];
    expect(postsForDay(plan({ term: "2" }), d, posts).map((p) => p.id)).toEqual(["b"]);
  });
  it("says posted, taught, behind or not made", () => {
    const status = (dd, posts, today) => dayStatus(plan(), dd, posts, today);
    expect(status(d, [post({ planDay: "w5d1" })], WED2)).toBe("posted");
    expect(status({ ...d, taught: true }, [], WED2)).toBe("taught");
    expect(status(d, [post({ lesson: "Week 5" })], WED2)).toBe("behind");
    expect(status(d, [], MON2)).toBe("notmade");
    expect(status(day(5, 2), [], WED2)).toBe("notmade");
  });
  it("lists late days oldest first", () => {
    const p = plan({ days: [day(2, 1, MON2), day(1, 1, MON1), day(1, 2, WED1, { taught: true })] });
    expect(behindDays(p, [], WED2).map((x) => x.id)).toEqual(["w1d1", "w2d1"]);
  });
});

describe("noClassMoves", () => {
  const moved = (r) => r.moves.map((m) => [m.id, m.from, m.to]);
  it("moves the suspended lesson and the later ones down, labels and ids unchanged", () => {
    const p = plan({ days: four() });
    const r = noClassMoves(p, [], WED1);
    expect(r.dates).toEqual([WED1]);
    expect(moved(r)).toEqual([["w1d2", WED1, MON2], ["w2d1", MON2, WED2], ["w2d2", WED2, MON3]]);
    const next = applyNoClass(p, r, "  Typhoon  ");
    expect(next.days.map((x) => [x.id, x.week, x.day, x.date])).toEqual(
      [["w1d1", 1, 1, MON1], ["w1d2", 1, 2, MON2], ["w2d1", 2, 1, WED2], ["w2d2", 2, 2, MON3]]);
    expect(next.noClass).toEqual([{ date: WED1, reason: "Typhoon" }]);
  });
  it("handles two suspended days in a row", () => {
    const r = noClassMoves(plan({ days: four() }), [], WED1, MON2);
    expect(r.dates).toEqual([WED1, MON2]);
    expect(moved(r)).toEqual([["w1d2", WED1, WED2], ["w2d1", MON2, MON3], ["w2d2", WED2, WED3]]);
  });
  it("moves a posted lesson on the suspended date; a later posted one stays and keeps its date", () => {
    const posts = [{ id: "a", title: "A", lesson: "", planDay: "w1d2", dueDate: WED1 },
      { id: "b", title: "B", lesson: "", planDay: "w2d1", dueDate: "" }];
    const r = noClassMoves(plan({ days: four() }), posts, WED1);
    expect(moved(r)).toEqual([["w1d2", WED1, WED2], ["w2d2", WED2, MON3]]);
    expect(r.duePosts).toEqual([{ id: "a", title: "A", dueDate: WED1 }]);
  });
  it("leaves taught days where they are", () => {
    const days = four();
    days[2].taught = true;
    expect(moved(noClassMoves(plan({ days }), [], WED1))).toEqual([["w1d2", WED1, WED2], ["w2d2", WED2, MON3]]);
  });
  it("counts lessons that no longer fit", () => {
    const r = noClassMoves(plan({ days: four(), termEnd: WED2 }), [], WED1);
    expect(r.over).toBe(1);
    expect(r.moves.at(-1)).toMatchObject({ id: "w2d2", to: "" });
  });
  it("records a class day with no lesson and moves nothing", () => {
    const r = noClassMoves(plan({ days: four() }), [], MON4);
    expect([r.dates, r.moves]).toEqual([[MON4], []]);
  });
  it.each([
    ["the same date twice", plan({ noClass: [{ date: WED1, reason: "" }] }), WED1, WED1],
    ["no class days set", plan({ classDays: [] }), WED1, WED1],
    ["a reversed range", plan(), MON2, MON1],
    ["a day without class", plan(), "2030-07-02", "2030-07-02"],
    ["a bad date", plan(), "soon", "soon"],
  ])("refuses %s", (_, p, from, to) => expect(noClassMoves(p, [], from, to).error).toBeTruthy());
  it("refuses a range that would not fit in a plan, such as a mistyped year", () => {
    expect(noClassMoves(plan({ classDays: [1, 2, 3, 4, 5] }), [], "2030-07-01", "2031-07-01").error).toMatch(/Check the dates/);
  });
  it("changes none of its inputs", () => {
    const p = plan({ days: four() });
    const copy = structuredClone(p);
    applyNoClass(p, noClassMoves(p, [], WED1), "x");
    proposeDates(p.days, p);
    expect(p).toEqual(copy);
  });
});

describe("rows", () => {
  const row = (over = {}) => ({ week: 1, day: 1, topic: "Loops", competency: "", date: "", ...over });
  it("accepts good rows", () => expect(validateRows([row(), row({ day: 2, date: MON1 })])).toEqual([]));
  it.each([
    ["week", { week: 0 }], ["week", { week: 61 }], ["week", { week: 1.5 }], ["day", { day: 11 }],
    ["topic", { topic: "  " }], ["topic", { topic: "x".repeat(201) }],
    ["competency", { competency: "x".repeat(501) }], ["date", { date: "2030-02-30" }],
  ])("flags a bad %s", (field, over) => {
    expect(validateRows([row(over)]).map((e) => [e.index, e.field])).toEqual([[0, field]]);
  });
  it("flags the same week and day twice", () => {
    expect(validateRows([row(), row()]).map((e) => e.index)).toEqual([1]);
  });
  it("keeps a competency that was left blank on a retyped row", () => {
    const p = plan({ days: [day(1, 1, MON1, { competency: "Old words" })] });
    expect(mergeRows(p, [row({ topic: "Fixed" })], []).plan.days[0].competency).toBe("Old words");
  });
  it("adds new days, updates open ones, and leaves posted or taught ones", () => {
    const p = plan({ days: [day(1, 1, MON1), day(1, 2, WED1, { taught: true }), day(2, 1, MON2)] });
    const posts = [{ id: "a", title: "A", lesson: "", planDay: "w2d1" }];
    const { plan: next, kept } = mergeRows(p, [
      row({ topic: "New 1.1", competency: "c" }), row({ day: 2, topic: "New 1.2" }),
      row({ week: 2, topic: "New 2.1" }), row({ week: 3, topic: "New 3.1", date: MON3 }),
    ], posts);
    expect(next.days.map((x) => x.topic)).toEqual(["New 1.1", "Sample 1.2", "Sample 2.1", "New 3.1"]);
    // A blank date keeps the one already set.
    expect([next.days[0].id, next.days[0].date, next.days[0].competency]).toEqual(["w1d1", MON1, "c"]);
    expect(next.days[3]).toMatchObject({ week: 3, day: 1, date: MON3, taught: false });
    expect(next.days[3].id).toMatch(/^[a-z0-9]{12}$/);
    expect(kept.map((x) => x.id)).toEqual(["w1d2", "w2d1"]);
  });
});
