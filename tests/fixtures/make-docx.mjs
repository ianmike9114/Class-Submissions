// Builds a small synthetic .docx in memory for tests. No real file is ever
// committed. The CRC fields are left 0: the reader does not check them.
import { deflateRawSync } from "node:zlib";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const para = (text) => `<w:p><w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;

// A cell is text, or {text, span, merged, nested}.
function cell(c) {
  const o = typeof c === "object" ? c : { text: c };
  const pr = `${o.span ? `<w:gridSpan w:val="${o.span}"/>` : ""}${o.merged ? "<w:vMerge/>" : ""}`;
  return `<w:tc><w:tcPr>${pr}</w:tcPr>${para(o.text || "")}${o.nested ? table(o.nested) : ""}</w:tc>`;
}
export const table = (rows) => `<w:tbl>${rows.map((r) => `<w:tr>${r.map(cell).join("")}</w:tr>`).join("")}</w:tbl>`;

export const documentXml = (body) =>
  `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;

function zip(entries, { store = false, flags = 0 } = {}) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const raw = Buffer.from(content, "utf8");
    const data = store ? raw : deflateRawSync(raw);
    const nameBuf = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(flags, 8);
    dir.writeUInt16LE(store ? 0 : 8, 10);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(raw.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt32LE(offset, 42);
    parts.push(local, nameBuf, data);
    central.push(dir, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

// Looks enough like a File for readBow(): name, size, arrayBuffer().
export function fakeFile(name, buffer) {
  return { name, size: buffer.length, arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length) };
}
export function docxBuffer(body, options) {
  return zip([["[Content_Types].xml", "<Types/>"], ["word/document.xml", documentXml(body)]], options);
}
export const docxFile = (body, { name = "sample.docx", ...options } = {}) => fakeFile(name, docxBuffer(body, options));
