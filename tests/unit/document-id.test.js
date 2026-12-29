// A record's id is the id of its document. A stored field with the same name
// must never take its place, on any list built from stored data.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { parseAst } from "rollup/parseAst";
import { escAttr } from "../../js/shared.js";

const dir = new URL("../../js/", import.meta.url);
const src = (f) => readFileSync(new URL(f, dir), "utf8").replace(/\r\n/g, "\n");
const snap = (id, data) => ({ id, data: () => data });

describe("a stored id field", () => {
  it("does not replace the document id on the enrolled list", () => {
    const code = src("teacher.js");
    const body = code.match(/async function openEnrolled\([\s\S]*?\n}\n/)[0];
    const rows = body.match(/const rows = ([\s\S]*?);\n/)[1];
    const got = new Function("enrollSnaps", "ownedByViewAs", "sectionMap", `return ${rows};`)(
      [{ docs: [snap("c_u", { id: "stored", sectionId: "c", studentName: "A" })] }], () => true, new Map());
    expect(got.map((r) => r.id)).toEqual(["c_u"]);
  });

  it("does not replace the document id on the unfinished quiz list", async () => {
    const body = src("teacher.js").match(/async function loadQuizReviewData\([\s\S]*?\n}\n/)[0];
    const card = {};
    const deps = {
      db: {}, doc: () => null, getDoc: async () => null, where: () => null, ownerScopedQuery: () => null,
      getDocs: async () => ({ docs: [snap("a_u", { id: "stored", studentUID: "u", studentName: "A" })] }),
      quizQuestions: async () => [], document: { createElement: () => card }, escAttr,
      formatDuration: () => "", quizTimeLimitSeconds: () => 0, displayStudentName: (n) => n,
    };
    const load = new Function(...Object.keys(deps), `${body}; return loadQuizReviewData;`)(...Object.values(deps));
    await load("a", {}, []);
    expect(card.innerHTML).toContain(`data-quiz-reset-attempt="a_u"`);
  });

  it("is never spread over a document id anywhere in js/", () => {
    // Object literals with `id: x.id` followed by `...x.data()`.
    const bad = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".js"))) {
      const code = src(file);
      (function walk(n) {
        if (n.type === "ObjectExpression") {
          const at = n.properties.findIndex((p) => p.key?.name === "id" && /\.id$/.test(code.slice(p.value.start, p.value.end)));
          const later = at < 0 ? [] : n.properties.slice(at + 1);
          if (later.some((p) => p.type === "SpreadElement" && /\.data\(\)$/.test(code.slice(p.argument.start, p.argument.end)))) {
            bad.push(`${file}: ${code.slice(n.start, n.end)}`);
          }
        }
        Object.values(n).flat().forEach((v) => v && typeof v.type === "string" && walk(v));
      })(parseAst(code));
    }
    expect(bad).toEqual([]);
  });
});
