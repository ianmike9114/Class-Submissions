// Lesson plan dates, "Behind" and No class moves. No page code and no Firebase,
// so it is all unit tested. Dates are "YYYY-MM-DD" text, worked out in UTC.
// Weekdays: 0 = Sunday to 6 = Saturday. Nothing here changes its inputs.
import { parseTopic } from "./topic-order.js?v=2";

const DAY_MS = 86400000;
const toMs = (date) => Date.parse(date + "T00:00:00Z");
const toDate = (ms) => new Date(ms).toISOString().slice(0, 10);

export const todayPH = (nowMs = Date.now()) => toDate(nowMs + 8 * 3600000);
export const addDays = (date, n) => toDate(toMs(date) + n * DAY_MS);
export const weekdayOf = (date) => new Date(toMs(date)).getUTCDay();
export function isDate(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const ms = toMs(v);
  return !Number.isNaN(ms) && toDate(ms) === v;
}

export function emptyPlan({ ownerEmail, sectionId, term, schoolYear }) {
  return {
    ownerEmail, sectionId, term: term || "", schoolYear: schoolYear || "",
    termStart: "", termEnd: "", classDays: [], noClass: [], days: [], rev: 0,
  };
}

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
export function newDayId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => ID_CHARS[b % 36]).join("");
}

const isHoliday = (plan, date) => plan.noClass.some((n) => n.date === date);
export function isClassDay(plan, date) {
  return plan.classDays.includes(weekdayOf(date)) && !isHoliday(plan, date);
}

const byWeekDay = (a, b) => a.week - b.week || a.day - b.day;
const mondayOf = (date) => addDays(date, -((weekdayOf(date) + 6) % 7));
const SEARCH_DAYS = 400;
const MAX_NO_CLASS = 200; // the same limit as firestore.rules

// Fills only blank dates, in week then day order. Teaching week N is the Nth
// calendar week of the term that has a class day, so a break week does not count.
export function proposeDates(days, plan) {
  const out = days.map((d) => ({ ...d }));
  if (!isDate(plan.termStart) || !plan.classDays.length) return out;
  const last = isDate(plan.termEnd) ? plan.termEnd : addDays(plan.termStart, SEARCH_DAYS);
  const classDates = [];
  const weekStarts = [];
  for (let i = 0; i <= SEARCH_DAYS; i++) {
    const date = addDays(plan.termStart, i);
    if (date > last) break;
    if (!isClassDay(plan, date)) continue;
    classDates.push(date);
    if (weekStarts.at(-1) !== mondayOf(date)) weekStarts.push(mondayOf(date));
  }
  const taken = new Set(out.map((d) => d.date).filter(Boolean));
  let notBefore = plan.termStart;
  for (const d of [...out].sort(byWeekDay)) {
    if (!d.date) {
      const weekStart = weekStarts[d.week - 1];
      const from = weekStart && weekStart > notBefore ? weekStart : notBefore;
      d.date = (weekStart && classDates.find((c) => c >= from && !taken.has(c))) || "";
      if (d.date) taken.add(d.date);
    }
    if (d.date && addDays(d.date, 1) > notBefore) notBefore = addDays(d.date, 1);
  }
  return out;
}

const termNumber = (text) => /\bterm\s*(\d+)/i.exec(String(text || ""))?.[1];

// A post belongs to a day by its planDay. Posts without one (made before the
// planner) count when their topic names the same week AND day.
export function postsForDay(plan, day, posts) {
  return posts.filter((post) => {
    if (post.planDay) return post.planDay === day.id;
    const t = parseTopic(post.lesson);
    if (!t || t.week !== day.week || t.day !== day.day) return false;
    const named = termNumber(post.lesson);
    // The subject stores its term as "1", "2" or "3".
    const mine = /\d+/.exec(plan.term)?.[0];
    return !named || !mine || named === mine;
  });
}

export function dayStatus(plan, day, posts, today) {
  if (postsForDay(plan, day, posts).length) return "posted";
  if (day.taught) return "taught";
  return day.date && day.date < today ? "behind" : "notmade";
}

export function behindDays(plan, posts, today) {
  return plan.days.filter((d) => dayStatus(plan, d, posts, today) === "behind")
    .sort((a, b) => a.date.localeCompare(b.date) || byWeekDay(a, b));
}

// What "No class" from `from` to `to` would do. Nothing is saved here.
export function noClassMoves(plan, posts, from, to = from) {
  if (!plan.classDays.length) return { error: "Fill in the class schedule first." };
  if (!isDate(from) || !isDate(to)) return { error: "Pick a date." };
  if (to < from) return { error: "The last date is before the first date." };
  if (addDays(from, SEARCH_DAYS) < to) return { error: "That range is too long." };
  const held = new Set(plan.days.map((d) => d.date).filter(Boolean));
  const dates = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    if (isClassDay(plan, date) || held.has(date)) dates.push(date);
  }
  if (!dates.length) {
    return { error: "There is no class to cancel there (not a class day, or already marked No class)." };
  }
  if (plan.noClass.length + dates.length > MAX_NO_CLASS) return { error: "That is too many No class dates. Check the dates." };
  const off = new Set(dates);
  const unposted = (d) => !postsForDay(plan, d, posts).length;
  const movable = plan.days.filter((d) => !d.taught && d.date && (off.has(d.date) || (d.date > from && unposted(d))));
  const result = { dates, moves: [], over: 0, duePosts: [] };
  if (!movable.some((d) => off.has(d.date))) return result;

  const movingDates = new Set(movable.map((d) => d.date));
  const taken = new Set(plan.days.filter((d) => !movable.includes(d) && d.date).map((d) => d.date));
  const end = [...movingDates].sort().at(-1);
  const oldSlots = [];
  for (let date = from; date <= end; date = addDays(date, 1)) {
    if (movingDates.has(date) || (isClassDay(plan, date) && !taken.has(date))) oldSlots.push(date);
  }
  const newSlots = [];
  for (let i = 0; i <= SEARCH_DAYS && newSlots.length < oldSlots.length; i++) {
    const date = addDays(from, i);
    if (isDate(plan.termEnd) && date > plan.termEnd) break;
    if (isClassDay(plan, date) && !off.has(date) && !taken.has(date)) newSlots.push(date);
  }
  for (const d of [...movable].sort((a, b) => a.date.localeCompare(b.date) || byWeekDay(a, b))) {
    const next = newSlots[oldSlots.indexOf(d.date)] || "";
    if (next === d.date) continue;
    if (!next) result.over++;
    result.moves.push({ id: d.id, week: d.week, day: d.day, from: d.date, to: next });
    for (const p of postsForDay(plan, d, posts)) {
      if (p.dueDate) result.duePosts.push({ id: p.id, title: p.title, dueDate: p.dueDate });
    }
  }
  return result;
}

export function applyNoClass(plan, result, reason = "") {
  const moved = new Map(result.moves.map((m) => [m.id, m.to]));
  const text = String(reason).trim().slice(0, 100);
  return {
    ...plan,
    days: plan.days.map((d) => (moved.has(d.id) ? { ...d, date: moved.get(d.id) } : { ...d })),
    noClass: [...plan.noClass.filter((n) => !result.dates.includes(n.date)), ...result.dates.map((date) => ({ date, reason: text }))]
      .sort((a, b) => a.date.localeCompare(b.date)),
  };
}

export function validateRows(rows) {
  const errors = [];
  const seen = new Set();
  const whole = (v, max) => Number.isInteger(v) && v >= 1 && v <= max;
  rows.forEach((r, index) => {
    const bad = (field, message) => errors.push({ index, field, message });
    const topic = String(r.topic || "").trim();
    if (!whole(r.week, 60)) bad("week", "Week is a number from 1 to 60.");
    if (!whole(r.day, 10)) bad("day", "Day is a number from 1 to 10.");
    if (!topic) bad("topic", "Type the topic.");
    else if (topic.length > 200) bad("topic", "Keep the topic to 200 characters.");
    if (String(r.competency || "").length > 500) bad("competency", "Keep the competency to 500 characters.");
    if (r.date && !isDate(r.date)) bad("date", "That is not a real date.");
    if (whole(r.week, 60) && whole(r.day, 10)) {
      const key = `${r.week}/${r.day}`;
      if (seen.has(key)) bad("day", `Week ${r.week} Day ${r.day} is typed twice.`);
      seen.add(key);
    }
  });
  return errors;
}

// Adds typed or proposed rows to the plan by week and day. A day that is posted
// or taught is never rewritten, and no day is ever removed.
export function mergeRows(plan, rows, posts) {
  const days = plan.days.map((d) => ({ ...d }));
  const kept = [];
  for (const row of rows) {
    const fields = { topic: String(row.topic).trim(), competency: String(row.competency || "").trim() };
    const at = days.findIndex((d) => d.week === row.week && d.day === row.day);
    if (at === -1) {
      days.push({ id: newDayId(), week: row.week, day: row.day, ...fields, date: row.date || "", taught: false });
    } else if (days[at].taught || postsForDay(plan, days[at], posts).length) {
      kept.push({ id: days[at].id, week: row.week, day: row.day });
    } else {
      // A blank competency or date keeps what is already there.
      days[at] = { ...days[at], ...fields, competency: fields.competency || days[at].competency, date: row.date || days[at].date };
    }
  }
  return { plan: { ...plan, days }, kept };
}
