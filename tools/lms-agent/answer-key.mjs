// The module's private answer key. Local files only, under tools/lms-agent/private/ (git-ignored):
// never Firestore, never anything a student can open.
//   node tools/lms-agent/answer-key.mjs --from-content <module-content.js> --out <key.json>
//   node tools/lms-agent/answer-key.mjs --check <key.json>
//   node tools/lms-agent/answer-key.mjs --save <key.json> --assignment <id> [--title "..."]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMain } from "./cli.mjs";

const privateDir = () => process.env.LMS_PRIVATE_DIR || join(dirname(fileURLToPath(import.meta.url)), "private");
const isText = (s) => typeof s === "string" && !!s.trim();
const readJson = (file) => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const writeJson = (file, data) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(data, null, 2)); };
const unique = (list) => new Set(list).size === list.length;

export const keyItems = (key) => key.parts.flatMap((p) => p.items);

export function validateKey(key) {
  const fail = (why) => { throw new Error(`Invalid answer key: ${why}.`); };
  if (!Array.isArray(key?.parts) || !key.parts.length) fail("parts must be a non-empty list");
  for (const p of key.parts) {
    if (!isText(p?.part)) fail("every part needs a name");
    if (!Array.isArray(p.items) || !p.items.length || p.total !== p.items.length) fail(`${p.part}: total must equal the number of items`);
    for (const i of p.items) {
      if (!isText(i?.label)) fail(`${p.part}: every item needs a label`);
      if (i.open !== true && !isText(i.answer)) fail(`item ${i.label} has no answer (mark it open if it has no single right answer)`);
      if (i.accept !== undefined && !(Array.isArray(i.accept) && i.accept.every(isText))) fail(`item ${i.label}: accept must be a list of answers`);
    }
  }
  if (!unique(key.parts.map((p) => p.part))) fail("part names must be unique");
  if (!unique(keyItems(key).map((i) => i.label))) fail("item labels must be unique");
  return key;
}

// ----- from the offline-module content file (same fields its printed key uses) -----
const letter = (i) => (Number.isInteger(i) && i >= 0 ? String.fromCharCode(65 + i) : "");
const roman = (n) => ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"][n - 1] || String(n);
const trueFalse = (v) => (v ? { answer: "True", accept: ["T"] } : { answer: "False", accept: ["F"] });
// "Power supply (power cord/PSU)" also accepts "Power supply" and "power cord/PSU".
const written = (answer) => {
  const m = String(answer ?? "").match(/^(.+?)\s*\((.+)\)$/);
  return m ? { answer: String(answer), accept: [m[1], m[2]] } : { answer: String(answer ?? "") };
};

const ITEMS = {
  mcq: (a) => a.items.map((i) => ({ answer: letter(i.correctIndex), accept: [i.choices?.[i.correctIndex]].filter(isText) })),
  identification: (a) => a.items.map((i) => written(i.answer)),
  fillBlank: (a) => a.items.map((i) => written(i.answer)),
  trueFalse: (a) => a.items.map((i) => (typeof i.answer === "boolean" ? trueFalse(i.answer) : { answer: "" })),
  matching: (a) => (a.correctPairs || []).map((r) => ({ answer: letter(r), accept: [a.columnB?.[r]].filter(isText) })),
  classification: (a) => a.items.map((i) => ({ answer: letter(i.categoryIndex), accept: [a.categories?.[i.categoryIndex]].filter(isText) })),
  // One item per printed step (A, B, C...): the answer is that step's position.
  sequencing: (a) => a.steps.map((_, i) => ({ answer: a.correctOrder?.includes(i) ? String(a.correctOrder.indexOf(i) + 1) : "" })),
  errorSpotting: (a) => a.items.map((i) => ({ open: true, answer: String(i.correction || "") })),
  graphicOrganizer: (a) => a.rows.flatMap((r) => (r.cells || []).map((c) => ({ open: true, answer: String(c) }))),
  essay: (a) => a.items.map(() => ({ open: true })),
  reflection: (a) => (a.items || [{}]).map(() => ({ open: true })),
};

// data = the content file's `data` export. The pretest is diagnostic and not part of the score.
export function keyFromContent(data) {
  const halves = [["I", data?.worksheet?.activities], ["II", data?.worksheet?.summativeEvaluation?.activities]];
  const parts = halves.flatMap(([half, activities]) => (activities || []).map((a, n) => {
    if (!ITEMS[a.type]) throw new Error(`Cannot read activity type "${a.type}": write the answer key JSON by hand.`);
    const items = ITEMS[a.type](a).map((item, i) => ({ label: `${half}-${roman(n + 1)}-${i + 1}`, ...item }));
    return { part: `Part ${half} - ${roman(n + 1)}. ${a.title}`, total: items.length, items };
  }));
  return validateKey({ parts });
}

// "I-I-3, I-I-7" -> "Multiple Choice 3, 7", named after the activity. Raw labels when that is not possible.
export function readableItems(key, labels) {
  if (!key) return labels.join(", ");
  const titles = key.parts.map((p) => {
    const m = p.part.match(/^(Part [IVX]+)\s*-\s*[IVX]+\.\s*(.+)$/);
    return m ? { half: m[1], title: m[2] } : { half: "", title: p.part };
  });
  const known = new Set();
  const groups = key.parts.flatMap((p, i) => {
    const wrong = p.items.map((item) => item.label).filter((l) => labels.includes(l));
    wrong.forEach((l) => known.add(l));
    if (!wrong.length) return [];
    const numbers = p.items.map((item) => item.label.match(/\d+$/)?.[0]);
    if (numbers.includes(undefined) || !unique(numbers)) return [wrong.join(", ")];
    const { half, title } = titles[i];
    const name = titles.filter((t) => t.title === title).length > 1 ? `${half} ${title}` : title;
    return [`${name} ${wrong.map((l) => l.match(/\d+$/)[0]).join(", ")}`];
  });
  const unknown = labels.filter((l) => !known.has(l));
  return [...groups, ...(unknown.length ? [unknown.join(", ")] : [])].join("; ");
}

// ----- private storage -----
export function answerKeyPath(assignmentId) {
  if (!/^[\w-]+$/.test(String(assignmentId || ""))) throw new Error(`Not a usable assignment id: ${assignmentId}`);
  return join(privateDir(), "answer-keys", `${assignmentId}.json`);
}

export function saveKey(assignmentId, key, { title = "", now = Date.now() } = {}) {
  const file = answerKeyPath(assignmentId);
  writeJson(file, { assignmentId, title, savedAt: now, parts: validateKey(key).parts });
  return file;
}

// null when this assignment has no key. A damaged key is an error, never "no key".
export function loadKey(assignmentId) {
  const file = answerKeyPath(assignmentId);
  try {
    const key = validateKey(readJson(file));
    if (key.assignmentId !== assignmentId) throw new Error("it belongs to another assignment");
    return key;
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw new Error(`Answer key for ${assignmentId} is unreadable (${e.message}).`);
  }
}

export const loadKeyFile = (file) => validateKey(readJson(file));

// ----- Drive ids of uploaded answer-key files, so they are never posted -----
const filesList = () => join(privateDir(), "answer-key-files.json");

export function keyFileIds() {
  try { return readJson(filesList()).ids.map((x) => x.id); }
  catch (e) {
    if (e.code === "ENOENT") return [];
    throw new Error(`Cannot read ${filesList()} (${e.message}).`);
  }
}

export function recordKeyFile({ id, file, now = Date.now() }) {
  let ids = [];
  try { ids = readJson(filesList()).ids; } catch (e) { if (e.code !== "ENOENT") throw e; }
  writeJson(filesList(), { ids: [...ids.filter((x) => x.id !== id), { id, file, at: now }] });
}

export function driveFileId(url) {
  const m = String(url || "").match(/\/d\/([\w-]+)/) || String(url || "").match(/[?&]id=([\w-]+)/);
  return m ? m[1] : null;
}

// ----- keep the key out of what students read -----
export const plain = (s) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export const containsPhrase = (text, phrase) => !!plain(phrase) && ` ${plain(text)} `.includes(` ${plain(phrase)} `);
export const answersOf = (item) => [item.answer, ...(item.accept || [])].filter(isText);

// True when the text is written like an answer key, or lists answers by number.
export function looksLikeKey(text, key) {
  if (/correct answers? (is|are)\b|answer key\s*[:=]|\banswers?\s*[:=]\s*([A-H]\b[\s,]*){3}/i.test(text)) return true;
  if (!key) return false;
  const short = new Set(keyItems(key).filter((i) => !i.open).flatMap(answersOf).map(plain));
  // three or more "1. B" / "2) True" pairs that are answers in the key
  const numbered = [...String(text).matchAll(/(?<![\w.-])\d{1,2}\s*(?:[.):]\s+|=\s*)([\p{L}\p{N}]+)(?=\s*(?:[,;.]|$|\d{1,2}\s*[.):=]))/gu)];
  return numbered.filter((m) => short.has(plain(m[1]))).length >= 3;
}

// Why this post would expose the key, or null. A single short answer or a reworded one is not caught.
export function postLeak(post, key, fileIds = []) {
  // `texts` and `links` are the planner preview's rubric, chat message and file links.
  const { link, rubricLink, uploadLink, title, lesson, instructions, texts = [], links = [] } = post;
  const written = [title, lesson, instructions, ...texts].map((t) => String(t || ""));
  if ([link, rubricLink, uploadLink, ...links].some((u) => fileIds.includes(driveFileId(u)))
    || fileIds.some((id) => written.some((t) => t.includes(id)))) {
    return "a link points to the answer key file";
  }
  if (!key) return null;
  const long = keyItems(key).flatMap(answersOf).filter((a) => plain(a).split(" ").length >= 5);
  for (const text of written) {
    if (/correct answers? (is|are)\b|answer key\s*[:=]|\banswers?\s*[:=]\s*([A-H]\b[\s,]*){3}/i.test(text)) return "the text reads like an answer key";
    if (long.some((a) => containsPhrase(text, a))) return "the text contains an answer from the key";
    if (looksLikeKey(text, key)) return "the text lists numbered answers from the key";
  }
  return null;
}

if (isMain(import.meta.url)) {
  const a = parseArgs();
  try {
    const count = (key) => `${keyItems(key).length} items in ${key.parts.length} part(s)`;
    if (a["from-content"]) {
      if (!a.out) throw new Error("--out is required.");
      const key = keyFromContent(createRequire(import.meta.url)(resolve(a["from-content"])).data);
      writeJson(resolve(a.out), key);
      console.log(`Answer key written to ${a.out}: ${count(key)}.`);
    } else if (a.check) {
      console.log(`OK: ${count(loadKeyFile(a.check))}.`);
    } else if (a.save) {
      if (!a.assignment) throw new Error("--assignment is required.");
      const key = loadKeyFile(a.save);
      saveKey(a.assignment, key, { title: a.title === undefined ? "" : String(a.title) });
      console.log(`Answer key: saved privately, ${count(key)}, not posted.`);
    } else throw new Error("Use --from-content, --check or --save.");
  } catch (e) { console.error(e.message); process.exit(1); }
}
