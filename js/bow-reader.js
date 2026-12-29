// Reads a Budget of Work .docx in the browser, with no library: a .docx is a
// ZIP whose text is word/document.xml. Also run by the laptop helper (Node).
// Error messages never contain text from the file.

const MAX_FILE = 10 * 1024 * 1024;
const MAX_UNPACKED = 20 * 1024 * 1024;
export const MAX_TEXT = 60000; // the same limit as firestore.rules
const SAME = "(same as above)";

const fail = (message) => { throw new Error(message); };

export async function readBow(file) {
  if (file.size > MAX_FILE) fail("That file is over 10 MB.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const name = String(file.name || "");
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && /\.docx$/i.test(name)) fail("That file is password-protected. Save a copy without a password.");
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) fail("Pick a .docx file. An old .doc can be saved as .docx in Word.");
  const xml = new TextDecoder().decode(await unzipEntry(bytes, "word/document.xml"));
  const { text, tables } = documentXmlToText(xml);
  if (!text.trim()) fail("That file has no readable text.");
  if (text.length > MAX_TEXT) fail("That file is too long to read at once. Split the file by term.");
  return { text, fileName: name.slice(0, 200), tables };
}

export async function unzipEntry(bytes, wanted) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at) => view.getUint16(at, true);
  const u32 = (at) => view.getUint32(at, true);
  const damaged = "That file is damaged, or it is not a Word document.";
  let end = bytes.length - 22;
  while (end >= 0 && end > bytes.length - 66000 && u32(end) !== 0x06054b50) end--;
  if (end < 0 || u32(end) !== 0x06054b50) fail(damaged);
  let at = u32(end + 16);
  for (let i = u16(end + 10); i > 0; i--) {
    if (at + 46 > bytes.length || u32(at) !== 0x02014b50) fail(damaged);
    const nameLength = u16(at + 28);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    if (name === wanted) {
      if (u16(at + 8) & 1) fail("That file is password-protected. Save a copy without a password.");
      const method = u16(at + 10);
      const local = u32(at + 42);
      if (local + 30 > bytes.length) fail(damaged);
      const start = local + 30 + u16(local + 26) + u16(local + 28);
      const data = bytes.subarray(start, start + u32(at + 20));
      if (method === 0) return data.length > MAX_UNPACKED ? fail("That document is too large.") : data;
      if (method !== 8) fail(damaged);
      return inflate(data, damaged);
    }
    at += 46 + nameLength + u16(at + 30) + u16(at + 32);
  }
  return fail(damaged);
}

async function inflate(data, damaged) {
  if (typeof DecompressionStream === "undefined") fail("Update your browser, or type the rows.");
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    let step;
    try { step = await reader.read(); } catch { fail(damaged); }
    if (step.done) break;
    size += step.value.length;
    if (size > MAX_UNPACKED) {
      reader.cancel().catch(() => {});
      fail("That document is too large.");
    }
    chunks.push(step.value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (whole, e) => {
  if (e[0] !== "#") return ENTITIES[e] ?? whole;
  const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});

// Paragraphs become lines and a table row becomes "| a | b |". A cell merged
// from the row above says so, and a nested table is flattened into its cell.
export function documentXmlToText(xml) {
  const tags = /<(\/?)([A-Za-z][\w:.-]*)([^>]*?)(\/?)>|([^<]+)/g;
  const lines = [];
  const open = []; // tables being read, innermost last
  let line = "";
  let inText = false;
  let inRun = 0;
  let skip = 0; // inside deleted, moved-away or fallback content
  let tables = 0;
  const cell = () => open.at(-1)?.cell;
  const endLine = () => {
    const text = line.trim();
    line = "";
    if (!text) return;
    if (cell()) cell().parts.push(text);
    else lines.push(text);
  };
  for (const m of xml.matchAll(tags)) {
    const [, closing, tag, attrs, selfClosing, chars] = m;
    if (chars !== undefined) {
      if (inText && !skip) line += decode(chars);
      continue;
    }
    if (tag === "w:del" || tag === "w:moveFrom" || tag === "mc:Fallback") {
      if (!selfClosing) skip += closing ? -1 : 1;
      continue;
    }
    if (skip) continue;
    if (tag === "w:t") inText = !closing && !selfClosing;
    else if (tag === "w:r" && !selfClosing) inRun += closing ? -1 : 1;
    else if ((tag === "w:tab" || tag === "w:br" || tag === "w:cr") && inRun > 0) line += " ";
    else if (tag === "w:p" && (closing || selfClosing)) endLine();
    else if (tag === "w:tbl" && !selfClosing) {
      if (!closing) { endLine(); if (!open.length) tables++; open.push({ rows: [], row: null, cell: null }); continue; }
      const done = open.pop();
      if (cell()) cell().parts.push(done.rows.map((r) => r.join(" / ")).join(" "));
      else lines.push(...done.rows.map((r) => `| ${r.join(" | ")} |`));
    } else if (tag === "w:tr" && open.length) {
      const t = open.at(-1);
      if (!closing) t.row = [];
      else if (t.row) { t.rows.push(t.row); t.row = null; }
    } else if (tag === "w:tc" && open.length) {
      const t = open.at(-1);
      if (!closing) { t.cell = { parts: [], span: 1, merged: false }; continue; }
      endLine();
      const c = t.cell;
      t.cell = null;
      if (!c || !t.row) continue;
      const text = c.parts.join(" ").replace(/\|/g, "/");
      t.row.push(c.merged && !text ? SAME : text, ...Array(c.span - 1).fill(""));
    } else if (tag === "w:gridSpan" && cell()) {
      cell().span = Math.min(Math.max(Number(/w:val="(\d+)"/.exec(attrs)?.[1]) || 1, 1), 20);
    } else if (tag === "w:vMerge" && cell()) {
      cell().merged = !/w:val="restart"/.test(attrs);
    }
  }
  endLine();
  return { text: lines.join("\n"), tables };
}

// "3", "3-4", "Week 3", "Weeks 3 to 4".
function weeksIn(text) {
  const m = /^\s*(?:weeks?\s*)?(\d{1,2})(?:\s*(?:-|–|—|to|&)\s*(?:week\s*)?(\d{1,2}))?(?!\d)/i.exec(text);
  if (!m) return [];
  const first = Number(m[1]);
  const last = m[2] ? Number(m[2]) : first;
  if (first < 1 || last < first || last > 60 || last - first > 9) return [];
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

// What the file itself says: {weeks: Map<week, day count or null>}, or null.
// Day counts come only from a "Days"/"Duration" column; nothing is guessed.
export function bowFacts(text) {
  const weeks = new Map();
  const unsure = new Set();
  let columns = null;
  let current = [];
  let broke = false; // text between the header and this row
  for (const line of String(text).split("\n")) {
    const row = /^\| (.*) \|$/.exec(line)?.[1].split(" | ");
    if (!row) { broke = true; continue; }
    const week = row.findIndex((c) => /^\s*week(\/s|\(s\)|s)?(\s*(no\.?|number|#))?\s*$/i.test(c));
    if (week !== -1) {
      columns = { week, days: row.findIndex((c) => /\bdays\b|duration/i.test(c)) };
      current = [];
      broke = false;
      continue;
    }
    if (!columns) continue;
    const named = row[columns.week] || "";
    // After a break, a row that starts with no week number is another table's header.
    if (broke && named !== SAME && named.trim() && !weeksIn(named).length) columns = null;
    if (!columns) continue;
    broke = false;
    if (named !== SAME && named.trim()) current = weeksIn(named);
    const counted = columns.days === -1 ? "" : (row[columns.days] || "").trim();
    const count = /^(\d{1,2})(\s*days?)?$/i.exec(counted)?.[1];
    for (const w of current) {
      if (!weeks.has(w)) weeks.set(w, null);
      if (counted === SAME || !counted) continue;
      if (!count || current.length > 1) unsure.add(w);
      else weeks.set(w, (weeks.get(w) || 0) + Number(count));
    }
  }
  if (!weeks.size) {
    for (const line of String(text).split("\n")) {
      // A heading such as "Week 3: ...", not a sentence that mentions a week.
      if (!/^\s*(\|\s*)?weeks?\s*\d+(\s*(-|–|—|to|&)\s*(week\s*)?\d+)?\s*($|[:.|,(–—-])/i.test(line)) continue;
      for (const w of weeksIn(line.replace(/^\s*\|\s*/, ""))) weeks.set(w, null);
    }
  }
  for (const w of unsure) weeks.set(w, null);
  return weeks.size ? { weeks: new Map([...weeks].sort((a, b) => a[0] - b[0])) } : null;
}
