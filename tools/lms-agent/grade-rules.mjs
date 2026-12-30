// Pure grading rules shared by grade-publish and grade-report. No Firebase, no files.
import { answersOf, containsPhrase, keyItems, plain, readableItems } from "./answer-key.mjs";

// The teacher's completion rule: 80% or more done = cap, below that share x cap rounded up.
export function ruleScore(done, total, cap) {
  return done * 5 >= total * 4 ? cap : Math.ceil((done * cap) / total);
}

const isCount = (n) => Number.isInteger(n) && n >= 0;
const isText = (s) => typeof s === "string" && !!s.trim();
const sum = (list, key) => list.reduce((n, x) => n + x[key], 0);

function countsProblem({ done, total, parts, recount }) {
  if (!isCount(done) || !isCount(total) || total < 1 || done < 1 || done > total) return "done and total must be whole numbers with 0 < done <= total";
  if (!Array.isArray(parts) || !parts.length || !parts.every((p) => isText(p?.part) && isCount(p.done) && isCount(p.total) && p.total > 0 && p.done <= p.total)) {
    return "parts must list every part as {part, done, total} with 0 <= done <= total";
  }
  if (sum(parts, "done") !== done || sum(parts, "total") !== total) return `parts add up to ${sum(parts, "done")}/${sum(parts, "total")}, not ${done}/${total}`;
  if (recount !== undefined) {
    if (!isCount(recount?.done) || !isCount(recount?.total)) return "recount must be {done, total} in whole numbers";
    if (Math.abs(recount.done - done) > 1 || Math.abs(recount.total - total) > 1) {
      return `recount ${recount.done}/${recount.total} differs from ${done}/${total} by more than one item: resolve it or skip`;
    }
  }
  return null;
}

function rubricProblem({ criteria, score }, { cap, totalPoints }) {
  if (!Array.isArray(criteria) || !criteria.length || !criteria.every((c) => isText(c?.name) && Number.isFinite(c.score) && Number.isFinite(c.max) && c.max > 0 && c.score >= 0 && c.score <= c.max)) {
    return "criteria must list {name, score, max} with 0 <= score <= max";
  }
  if (sum(criteria, "max") !== Number(totalPoints)) return `criteria max points add up to ${sum(criteria, "max")}, not totalPoints ${totalPoints}`;
  const expected = Math.min(sum(criteria, "score"), cap);
  return score === expected ? null : `score ${score} does not match the criteria (${sum(criteria, "score")}, cap ${cap})`;
}

// The saved key fixes the worksheet's parts, its item labels and how many items can be checked.
function keyProblem({ parts, wrongItems, checked }, key, counted) {
  if (counted && !(parts.length === key.parts.length && key.parts.every((k) => parts.some((p) => p.part === k.part && p.total === k.total)))) {
    return `parts do not match the answer key: ${key.parts.map((k) => `"${k.part}" (${k.total})`).join(", ")}`;
  }
  const closed = keyItems(key).filter((i) => !i.open);
  const unknown = (wrongItems || []).filter((w) => !closed.some((i) => i.label === w));
  if (unknown.length) return `wrongItems not in the answer key (or open items): ${unknown.join(", ")}`;
  if (checked > closed.length) return `checked ${checked} counts open items: the answer key has ${closed.length} checkable items`;
  return null;
}

const rubricRecountProblem = ({ recount, score }, totalPoints) =>
  recount === undefined || (Number.isFinite(recount?.score) && Math.abs(recount.score - score) <= Number(totalPoints) * 0.1)
    ? null : "rubric recount must be {score} within 10% of totalPoints of the score: resolve it or skip";

// Private numbers for the teacher's report. They never change the score.
const noteProblem = ({ teacherNote }) =>
  teacherNote === undefined || (isText(teacherNote) && !/[\r\n]/.test(teacherNote)) ? null : "teacherNote must be one line of text";

function privateProblem(entry) {
  const { correct, checked, total, wrongItems, misconception } = entry;
  if (correct !== undefined || checked !== undefined) {
    if (!isCount(correct) || !isCount(checked) || correct > checked || (isCount(total) && checked > total)) return "correct and checked must be whole numbers with correct <= checked <= total";
  }
  if (wrongItems !== undefined && !(Array.isArray(wrongItems) && wrongItems.every(isText))) return "wrongItems must be a list of item labels";
  if (misconception !== undefined && (typeof misconception !== "string" || misconception.includes("\n"))) return "misconception must be one line of text";
  return noteProblem(entry);
}

// "script" alone is a normal word in programming feedback; only the checking kind is refused.
const AI_WORDS = [
  /\b(?:AI|A\.I\.)(?!\w)/,
  /\b(?:artificial intelligence|chat ?bot|chatgpt|gpt|claude|confidence)\b/i,
  /\b(?:grading|checking|marking|scoring) (?:script|algorithm|program|tool|bot)\b/i,
  /\b(?:checked|graded|scored|marked|reviewed|read) (?:by (?:a |an |the )?(?:script|bot|program|computer)|automatically)\b/i,
  /\b(?:automatically|computer[- ]) ?(?:checked|graded|scored|marked)\b/i,
  /\bautomated (?:check|grad|scor|mark)/i,
  /\bscript (?:gave|scored|graded|checked|marked|flagged|could not|cannot|couldn't|can't) (?!(?:an? )?(?:output|run|print))/i,
];

// Phrases that hand over an answer, with or without a saved key.
const GIVEAWAY = [
  /\banswer key\b/i,
  /\b(?:correct|right) answers?\s*(?:is|are|was|were|should|would|[:=])/i,
  /\banswers?\s*(?:is|are|should be|[:=])\s*(?:["'“]|true\b|false\b|\d)/i,
  /\b[Aa]nswers?\s*(?:is|are|should be|[:=])\s*[A-H]\b(?!\s+[a-z])/,
  /\bshould (?:be|have answered) ["'“]?(?:true|false)\b/i,
];

function givesAway(text, key, parts) {
  if (GIVEAWAY.some((re) => re.test(text))) return true;
  if (!key) return false;
  const items = keyItems(key);
  const labels = [...parts, ...key.parts].map((p) => p.part);
  // Two-word answers under 15 characters ("Safe Practice") are ordinary wording and pass.
  const phrases = items.flatMap(answersOf).filter((a) => plain(a).split(" ").length >= 3 || (plain(a).includes(" ") && plain(a).length >= 15));
  if (phrases.some((a) => containsPhrase(text, a) && !labels.some((l) => containsPhrase(l, a)))) return true;
  // One-word answers only count in the form "item 2 is True" or "1. B".
  const single = new Set(items.filter((i) => !i.open).flatMap(answersOf).map(plain).filter((a) => !a.includes(" ")));
  const told = [
    ...text.matchAll(/(?:\b(?:items?|numbers?|nos?\.)\s*|#)[\w-]*\d\s*(?:is|are|=|:|should be|should have been)\s*["'“]?([\p{L}\p{N}]+)/giu),
    ...text.matchAll(/(?<![\w-])\d{1,2}\s*[.)]\s*([A-H]|True|False)(?=\s*(?:[,;.]|$))/g),
  ];
  return told.some((m) => single.has(plain(m[1])));
}

// Names that are also everyday words are refused only when they address the student.
const ORDINARY_NAMES = new Set(["may", "one", "grace", "will", "mark", "joy", "hope", "faith", "page", "art", "king", "rose", "love", "angel", "sunny", "price", "young", "rich", "star", "long", "best", "bill"]);

function usesName(text, studentName) {
  const names = words(studentName).filter((w) => !NAME_PARTICLES.has(w.toLowerCase()));
  const any = names.join("|");
  if (names.length > 1 && new RegExp(`(?<!\\p{L})(${any})[\\s,-]+(${any})(?!\\p{L})`, "iu").test(text)) return true;
  return names.some((w) => {
    if (!ORDINARY_NAMES.has(w.toLowerCase())) return hasWord(text, w);
    const name = `(?:${w[0].toUpperCase()}${w.slice(1).toLowerCase()}|${w.toUpperCase()})`;
    const end = "(?=\\s*(?:[,.!?:;]|$))";
    return [
      `(?:[Gg]ood (?:work|job)|[Gg]reat (?:work|job)|[Nn]ice (?:work|job)|[Ww]ell done|[Kk]eep it up|[Hh]i|[Hh]ello|[Dd]ear|[Tt]hank you|[Tt]hanks),?\\s+${name}${end}`,
      `(?:^|[.!?]\\s+)${name},`,
      `,\\s*${name}(?=\\s*(?:[.!?]|$))`,
      `(?<!\\p{L})${name}['’]s(?!\\p{L})`,
    ].some((re) => new RegExp(re, "u").test(text));
  });
}
const NAME_PARTICLES = new Set(["del", "dela", "delos", "san", "santa", "sta", "sto", "los", "las", "jr", "sr", "iii"]);
const GENERIC_LABEL_WORDS = new Set(["part", "parts", "item", "items", "page", "section", "the", "and", "for"]);
const NUMBERED = /(?:\b(?:[Ii]tems?|[Pp]arts?|[Pp]ages?|[Nn]umbers?|[Nn]os?\.|ITEMS?|PARTS?|PAGES?))\s*(?:\d+|[IVX]+\b|[A-H]\b)|#\s*\d+/;

const words = (s) => String(s || "").split(/[^\p{L}]+/u).filter((w) => w.length >= 3);
const hasWord = (text, w) => new RegExp(`(?<!\\p{L})${w}(?!\\p{L})`, "iu").test(text);

// Why this student-facing text must not be sent, or null.
export function feedbackProblem(feedback, { studentName = "", partial = false, parts = [], key = null } = {}) {
  const text = String(feedback).trim();
  if (text.length > 300) return `feedback is ${text.length} characters, the limit is 300`;
  if (AI_WORDS.some((re) => re.test(text))) return "feedback must not mention AI, scripts or confidence";
  if (usesName(text, studentName)) return "feedback must not use the student's name";
  if (givesAway(text, key, parts)) return "feedback gives away an answer: say what to redo, not what the answer is";
  if (!partial || NUMBERED.test(text)) return null;
  const unfinished = parts.filter((p) => p.done < p.total);
  const lowest = Math.min(...unfinished.map((p) => p.done / p.total));
  const labels = unfinished.filter((p) => p.done / p.total === lowest).flatMap((p) => words(p.part));
  if (labels.some((w) => !GENERIC_LABEL_WORDS.has(w.toLowerCase()) && hasWord(text, w))) return null;
  return "partial score: the feedback must name what is missing (the part, item or page)";
}

const isRubric = (entry) => entry.basis === "rubric";

// A row the teacher changed himself on the review table: only the hard limits apply.
export function ownerEntryProblem({ score, feedback }, { cap }) {
  if (!Number.isFinite(score) || score < 0 || score > cap) return { error: `score ${score} outside 0 to ${cap}` };
  if (typeof feedback !== "string" || feedback.length > 500) return { error: "feedback must be text of at most 500 characters" };
  return { score };
}

// Decide one publish/return entry: { skip }, { error } or { score, computed }.
export function checkEntry(entry, { cap, totalPoints, studentName, flagged = false, minConfidence = 0.7, key = null }) {
  const publish = entry.action !== "return";
  const { score } = entry;
  if (publish && !Number.isFinite(score)) return { error: "score is not a finite number" };
  if (!isText(entry.feedback)) return { skip: "blank feedback" };
  const conf = Number(entry.confidence);
  if (!Number.isFinite(conf) || conf < minConfidence) return { skip: `confidence ${entry.confidence} below ${minConfidence}` };
  if (flagged && entry.flagReviewed !== true) return { error: "flagged by the copy check: skip it until the teacher decides, then set flagReviewed" };

  let computed;
  let parts = [];
  if (publish) {
    if (score <= 0 || score > cap) return { error: `score ${score} outside the allowed range (above 0, up to ${cap})` };
    if (entry.basis !== undefined && !["completion", "rubric"].includes(entry.basis)) return { error: `unknown basis "${entry.basis}"` };
    if (isRubric(entry)) {
      if (key && !isText(entry.overrideReason)) return { error: "this assignment has an answer key: count the items, or give overrideReason for rubric scoring" };
      const problem = rubricProblem(entry, { cap, totalPoints }) || rubricRecountProblem(entry, totalPoints);
      if (problem) return { error: problem };
      computed = score;
      parts = entry.criteria.map((c) => ({ part: c.name, done: c.score, total: c.max }));
    } else {
      const problem = countsProblem(entry);
      if (problem) return { error: problem };
      computed = ruleScore(entry.done, entry.total, cap);
      if (score !== computed && !isText(entry.overrideReason)) return { error: `score ${score} but the rule gives ${computed} for ${entry.done}/${entry.total}: fix it or give overrideReason` };
      parts = entry.parts;
    }
  }
  const problem = privateProblem(entry) || (key && keyProblem(entry, key, publish && !isRubric(entry)))
    || feedbackProblem(entry.feedback, { studentName, partial: publish && score < cap, parts, key });
  return problem ? { error: problem } : { score, computed };
}

export function median(numbers) {
  const s = numbers.filter((n) => n > 0).sort((a, b) => a - b);
  if (!s.length) return 0;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Reasons an entry should be recounted from the photos before the teacher sees it.
export function secondLook(entry, { cap, flagged = false, photos = 0, medianPhotos = 0 }) {
  const why = flagged ? ["flagged by the copy check"] : [];
  if (entry.action === "skip" || entry.action === "return") return why;
  const { done, total, score } = entry;
  const counted = !isRubric(entry) && total > 0;
  if (counted && done * 10 >= total * 7 && done * 10 < total * 9) why.push("share done between 70% and 89%");
  if (Number(entry.confidence) < 0.85) why.push("confidence under 0.85");
  if (entry.overrideReason || (counted && score !== ruleScore(done, total, cap))) why.push("score override");
  if (score === cap && photos > 0 && photos < medianPhotos) why.push("full score with fewer photos than the class median");
  return why;
}

// An entry on the second-look list must be recounted before a real publish.
export function recountMissing(entry, why) {
  if (!why.length || entry.action === "skip") return null;
  const done = entry.action === "return" ? entry.recount === true : entry.recount !== undefined;
  return done ? null : `on the second-look list (${why.join("; ")}): record recount before publishing`;
}

// What an entry overrides, for the teacher to see, or null.
export function overrideOf(entry, { cap, key = null }) {
  if (!isText(entry.overrideReason) || entry.action === "skip") return null;
  const what = !isRubric(entry) ? `score ${entry.score}, the rule gives ${ruleScore(entry.done, entry.total, cap)}`
    : key ? "rubric used although an answer key exists" : "rubric score with a note";
  return { what, reason: entry.overrideReason };
}

// A copy-flagged skip may already carry the numbers to publish if the teacher clears it.
export const hasCleared = (entry) => entry.done !== undefined || entry.score !== undefined;

function clearedProblem(entry, { cap, key, minConfidence }) {
  const { done, total, score } = entry;
  const counts = countsProblem(entry);
  if (counts) return counts;
  const computed = ruleScore(done, total, cap);
  if (!Number.isFinite(score) || score <= 0 || score > cap) return `score must be above 0 and at most ${cap}; the rule gives ${computed}`;
  if (score !== computed && !isText(entry.overrideReason)) return `score ${score} but the rule gives ${computed} for ${done}/${total}`;
  if (!(Number(entry.confidence) >= minConfidence)) return `confidence must be at least ${minConfidence}`;
  if (entry.recount === undefined) return "record recount too: flagged work is on the second-look list";
  return privateProblem(entry) || (key ? keyProblem(entry, key, true) : null);
}

// Why a skip entry's private fields are not usable, or null. A skip writes nothing either way.
export function skippedProblem(entry, { cap, flagged = false, key = null, minConfidence = 0.7 }) {
  const note = noteProblem(entry);
  if (note || !flagged || !hasCleared(entry)) return note;
  const problem = clearedProblem(entry, { cap, key, minConfidence });
  return problem && `"If cleared" fields: ${problem}`;
}

export function clearedText({ done, total, score, correct, checked }, cap) {
  return `If cleared: ${done}/${total} done, ${score}/${cap}${checked ? `, ${correct}/${checked} correct` : ""}`;
}

export const sentences = (first, second) => `${String(first).replace(/[.\s]+$/, "")}. ${second}`;

// Private "wrong items" wording for the report and the review table.
export function wrongText({ correct, checked, wrongItems = [] }, key) {
  if (checked > 0 && correct === 0) return `All ${checked}`;
  return Array.isArray(wrongItems) ? readableItems(key, wrongItems.map((w) => String(w).trim())) : "";
}
