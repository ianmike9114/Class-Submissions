// Numbers and labels on the teacher's overview screens.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { escAttr, displayStudentName } from "../../js/shared.js";

const src = readFileSync(new URL("../../js/teacher.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function lift(name, deps) {
  const m = src.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n}\\n`));
  return new Function(...Object.keys(deps), `${m[0]}; return ${name};`)(...Object.values(deps));
}

describe("super admin student list", () => {
  it("names the class section, not just the subject", async () => {
    const data = {
      teachers: [], submissions: [],
      subjects: [{ id: "s1", name: "ICT", ownerEmail: "t@x" }],
      sections: [{ id: "c1", sectionName: "11-Sample", subjectId: "s1", ownerEmail: "t@x" }],
      enrollments: [{ id: "e1", sectionId: "c1", ownerEmail: "t@x", studentUID: "u", studentName: "Made Up" }],
    };
    const buildOverviewData = lift("buildOverviewData", {
      db: null, collection: (_, name) => name,
      getDocs: async (name) => ({ docs: data[name].map((d) => ({ id: d.id, data: () => d })) }),
      ADMIN_EMAIL: "admin@x", currentUser: { email: "admin@x" }, ownerOf: (d) => d.ownerEmail, displayStudentName,
    });
    const { studentRows } = await buildOverviewData();
    expect(studentRows[0].section).toBe("11-Sample");
  });
});

describe("missing-activity overview percentage", () => {
  it("does not say 100% while one submission is missing", () => {
    const render = lift("renderNotRespondingOverview", { escAttr });
    const html = render([{ subjectName: "ICT", sections: [{ sectionName: "A", expectedCount: 400, submittedCount: 399, enrolledTotal: 40, rows: [] }] }]);
    expect(html).toContain("99% complete");
  });
});

describe("remove-student warning", () => {
  it("does not tell the teacher students type a join code (there is no box for it)", () => {
    expect(src).not.toContain("join again with the code");
    expect(src).toContain("join again with the class QR code or a new invite");
  });
});
