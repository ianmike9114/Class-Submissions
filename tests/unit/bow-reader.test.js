import { describe, it, expect } from "vitest";
import { readBow, documentXmlToText, bowFacts } from "../../js/bow-reader.js";
import { docxFile, fakeFile, para, table, documentXml } from "../fixtures/make-docx.mjs";

// All content here is made up.
const bow = table([
  ["Week", "Topic", "No. of Days"],
  ["1", "Sample tools & parts <basics>", "4"],
  ["2", "Mga halimbawang hakbang – ñ", "3 days"],
  ["Weeks 3-4", "Sample networks", "8"],
]);

describe("readBow", () => {
  it.each([["deflated", {}], ["stored", { store: true }]])("reads a %s file", async (_, options) => {
    const r = await readBow(docxFile(para("Sample Budget of Work") + bow, options));
    expect(r.fileName).toBe("sample.docx");
    expect(r.tables).toBe(1);
    expect(r.text).toContain("Sample Budget of Work");
    expect(r.text).toContain("| 1 | Sample tools & parts <basics> | 4 |");
    expect(r.text).toContain("hakbang – ñ");
  });
  it("keeps columns lined up with merged and spanned cells, and flattens a nested table", () => {
    const xml = documentXml(table([
      ["Week", "Topic", "Note"],
      ["1", { text: "Wide", span: 2 }],
      [{ text: "", merged: true }, { text: "Under", nested: [["In", "Side"]] }, "x"],
    ]));
    const lines = documentXmlToText(xml).text.split("\n");
    expect(lines[1]).toBe("| 1 | Wide |  |");
    expect(lines[2]).toBe("| (same as above) | Under In / Side | x |");
  });
  it("leaves deleted and fallback text out, and ignores tab stops", () => {
    const xml = documentXml(`<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t>Kept</w:t></w:r>
      <w:del><w:r><w:delText>Gone</w:delText></w:r></w:del><w:moveFrom><w:r><w:t>Moved</w:t></w:r></w:moveFrom>
      <mc:AlternateContent><mc:Fallback><w:r><w:t>Twice</w:t></w:r></mc:Fallback></mc:AlternateContent>
      <w:r><w:tab/><w:t>After &#65;&#x42; &quot;q&quot;</w:t></w:r></w:p>`);
    expect(documentXmlToText(xml).text).toBe('Kept After AB "q"');
  });
  it.each([
    ["not a .docx", fakeFile("notes.pdf", Buffer.from("%PDF-1.4")), /\.docx/],
    ["an old .doc", fakeFile("old.doc", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2])), /\.docx/],
    ["a password-protected file", fakeFile("locked.docx", Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2])), /password/],
    ["an encrypted entry", docxFile(para("x"), { flags: 1 }), /password/],
    ["a damaged file", fakeFile("bad.docx", Buffer.from("PK\u0003\u0004 nothing useful here at all")), /damaged/],
    ["an empty document", docxFile(""), /no readable text/],
    ["too much text", docxFile(para("word ".repeat(13000))), /by term/],
    ["a huge file", { name: "big.docx", size: 11 * 1024 * 1024, arrayBuffer: async () => new ArrayBuffer(0) }, /10 MB/],
  ])("refuses %s", async (_, file, message) => {
    await expect(readBow(file)).rejects.toThrow(message);
  });
  it("stops unpacking a file that expands far too much", async () => {
    await expect(readBow(docxFile(para("a".repeat(21 * 1024 * 1024))))).rejects.toThrow(/too large/);
  });
});

describe("bowFacts", () => {
  const facts = (body) => {
    const f = bowFacts(documentXmlToText(documentXml(body)).text);
    return f && [...f.weeks];
  };
  it("reads weeks and day counts from a table; a range gives no count", () => {
    expect(facts(bow)).toEqual([[1, 4], [2, 3], [3, null], [4, null]]);
  });
  it("adds up rows of one week, including merged week cells", () => {
    expect(facts(table([["Week", "Topic", "Days"], ["1", "a", "2"], [{ text: "", merged: true }, "b", "2"]]))).toEqual([[1, 4]]);
  });
  it("never counts a column of day numbers", () => {
    expect(facts(table([["Week", "Day", "Topic"], ["1", "3", "a"]]))).toEqual([[1, null]]);
  });
  it("falls back to Week headings when there is no table", () => {
    expect(facts(para("Week 1: sample") + para("See Week 9 later") + para("Weeks 2-3"))).toEqual([[1, null], [2, null], [3, null]]);
  });
  it("returns null when it cannot tell", () => {
    expect(facts(para("No numbers here"))).toBeNull();
  });
});

describe("bowFacts on headers and later tables", () => {
  const facts = (body) => {
    const f = bowFacts(documentXmlToText(documentXml(body)).text);
    return f && [...f.weeks.keys()];
  };
  it("accepts Week/s, and a sentence about a week is not a week list", () => {
    expect(facts(table([["Week/s", "Topic"], ["1", "a"], ["2", "b"]]) + para("Week 8 is the examination week."))).toEqual([1, 2]);
    expect(facts(para("Week 8 is the examination week."))).toBeNull();
  });
  it("takes no weeks from a later, unrelated table", () => {
    const later = table([["No.", "Reference"], ["7", "A made-up book"], ["9", "Another"]]);
    expect(facts(table([["Week", "Topic"], ["1", "a"], ["2", "b"]]) + para("References") + later)).toEqual([1, 2]);
  });
  it("still reads a table that continues after a break", () => {
    expect(facts(table([["Week", "Topic"], ["1", "a"]]) + para("Continued") + table([["2", "b"]]))).toEqual([1, 2]);
  });
});
