// Pure grading rules shared by grade-publish and grade-report. No Firebase, no files.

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

// Private numbers for the teacher's report. They never change the score.
function privateProblem({ correct, checked, total, wrongItems, misconception }) {
  if (correct !== undefined || checked !== undefined) {
    if (!isCount(correct) || !isCount(checked) || correct > checked || (isCount(total) && checked > total)) return "correct and checked must be whole numbers with correct <= checked <= total";
  }
  if (wrongItems !== undefined && !(Array.isArray(wrongItems) && wrongItems.every(isText))) return "wrongItems must be a list of item labels";
  if (misconception !== undefined && (typeof misconception !== "string" || misconception.includes("\n"))) return "misconception must be one line of text";
  return null;
}

const AI_WORDS = [
  /\b(?:AI|A\.I\.)(?!\w)/,
  /\b(?:artificial intelligence|chat ?bot|chatgpt|gpt|claude|algorithm|scripts?|scripted|confidence|automated|automatic(?:ally)?)\b/i,
];
const NAME_PARTICLES = new Set(["del", "dela", "delos", "san", "santa", "sta", "sto", "los", "las", "jr", "sr", "iii"]);
const GENERIC_LABEL_WORDS = new Set(["part", "parts", "item", "items", "page", "section", "the", "and", "for"]);
const NUMBERED = /(?:\b(?:[Ii]tems?|[Pp]arts?|[Pp]ages?|[Nn]umbers?|[Nn]os?\.|ITEMS?|PARTS?|PAGES?))\s*(?:\d+|[IVX]+\b|[A-H]\b)|#\s*\d+/;

const words = (s) => String(s || "").split(/[^\p{L}]+/u).filter((w) => w.length >= 3);
const hasWord = (text, w) => new RegExp(`(?<!\\p{L})${w}(?!\\p{L})`, "iu").test(text);

// Why this student-facing text must not be sent, or null.
export function feedbackProblem(feedback, { studentName = "", partial = false, parts = [] } = {}) {
  const text = String(feedback).trim();
  if (text.length > 300) return `feedback is ${text.length} characters, the limit is 300`;
  if (AI_WORDS.some((re) => re.test(text))) return "feedback must not mention AI, scripts or confidence";
  if (words(studentName).some((w) => !NAME_PARTICLES.has(w.toLowerCase()) && hasWord(text, w))) return "feedback must not use the student's name";
  if (!partial || NUMBERED.test(text)) return null;
  const unfinished = parts.filter((p) => p.done < p.total);
  const lowest = Math.min(...unfinished.map((p) => p.done / p.total));
  const labels = unfinished.filter((p) => p.done / p.total === lowest).flatMap((p) => words(p.part));
  if (labels.some((w) => !GENERIC_LABEL_WORDS.has(w.toLowerCase()) && hasWord(text, w))) return null;
  return "partial score: the feedback must name what is missing (the part, item or page)";
}

const isRubric = (entry) => entry.basis === "rubric";

// Decide one publish/return entry: { skip }, { error } or { score, computed }.
export function checkEntry(entry, { cap, totalPoints, studentName, flagged = false, minConfidence = 0.7 }) {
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
      const problem = rubricProblem(entry, { cap, totalPoints });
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
  const problem = privateProblem(entry) || feedbackProblem(entry.feedback, { studentName, partial: publish && score < cap, parts });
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
