// What the helper needs to know about a class, from a file only ian has:
// LMS_PRIVATE_DIR/helper-settings.json (see helper-settings.example.json).
// Group chat links live there and are never committed.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (file) => {
  try { return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch { return null; } // missing or damaged: the job stops with a plain reason
};

// Only a Facebook or Messenger address is ever offered to open.
export function chatLink(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" && /(^|\.)(facebook|messenger)\.com$/.test(u.hostname) ? u.href : "";
  } catch { return ""; }
}

// {header, classFolder, subject, learningArea, gradeLevel, chatName, chatUrl}, or null.
export function loadSettings(sectionId, {
  dir = process.env.LMS_PRIVATE_DIR,
  layout = join(HERE, "..", "lms-agent", "drive-layout.json"),
  chats = join(HERE, "..", "lms-agent", "messenger-chats.json"),
} = {}) {
  const file = dir ? read(join(dir, "helper-settings.json")) : null;
  const section = file?.sections?.[sectionId];
  if (!section || !read(layout)?.classFolders?.includes(section.classFolder) || !section.subject) return null;
  const known = read(chats)?.chats?.[sectionId] || {};
  return {
    header: file.header || {},
    classFolder: section.classFolder,
    subject: section.subject,
    learningArea: section.learningArea || section.subject,
    gradeLevel: String(section.gradeLevel || ""),
    chatName: section.chatName || known.name || "",
    chatUrl: chatLink(section.chatUrl || known.threadUrl),
  };
}

// Keys for the module app's own generator. Without them, or with
// "use": "claude", modules are written by Claude. Never log what this returns.
export function loadWriter({ dir = process.env.LMS_PRIVATE_DIR } = {}) {
  const writer = (dir ? read(join(dir, "helper-settings.json")) : null)?.moduleWriter;
  if (!writer || writer.use === "claude") return null;
  const groqApiKeys = [].concat(writer.groqApiKeys || []).map((k) => String(k).trim()).filter(Boolean);
  const geminiApiKey = String(writer.geminiApiKey || "").trim();
  return groqApiKeys.length || geminiApiKey ? { groqApiKeys, geminiApiKey } : null;
}
