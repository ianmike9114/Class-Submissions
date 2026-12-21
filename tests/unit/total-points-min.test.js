import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../../teacher.html", import.meta.url), "utf8");

describe("assignment total points inputs", () => {
  for (const id of ["assignment-total-points", "edit-assignment-total-points"]) {
    it(`${id} refuses zero and negative values (min >= 1)`, () => {
      const tag = html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))[0];
      const min = tag.match(/\smin="(\d+)"/);
      expect(min, "needs a min attribute").not.toBeNull();
      expect(Number(min[1])).toBeGreaterThanOrEqual(1);
    });
  }
});
