// Every form control written into the three pages needs a name a screen reader
// can speak. Markup built later by JavaScript is not covered.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import parse5 from "parse5";

function elements(node, ancestors = [], out = [], label = null) {
  for (const child of node.childNodes || []) {
    if (child.tagName) {
      const attrs = Object.fromEntries(child.attrs.map((a) => [a.name, a.value]));
      out.push({ tag: child.tagName, attrs, ancestors, node: child, label });
      elements(child, [...ancestors, child.tagName], out, child.tagName === "label" ? child : label);
    }
  }
  return out;
}

describe.each(["index.html", "student.html", "teacher.html"])("%s", (page) => {
  const all = elements(parse5.parse(readFileSync(new URL(`../../${page}`, import.meta.url), "utf8")));
  const ids = new Set(all.map((e) => e.attrs.id).filter(Boolean));
  const labelled = new Set(all.filter((e) => e.tag === "label").map((e) => e.attrs.for).filter(Boolean));
  const controls = all.filter((e) =>
    ["input", "select", "textarea"].includes(e.tag) && e.attrs.type !== "hidden");

  const hasName = ({ attrs, ancestors }) => {
    const by = (attrs["aria-labelledby"] || "").split(/\s+/).filter(Boolean);
    return labelled.has(attrs.id) || ancestors.includes("label") ||
      !!attrs["aria-label"]?.trim() || (by.length > 0 && by.every((id) => ids.has(id)));
  };

  it("labels every form control", () => {
    expect(controls.length).toBeGreaterThan(0);
    const unnamed = controls.filter((c) => !hasName(c)).map((c) => c.attrs.id || c.attrs.class || c.tag);
    expect(unnamed).toEqual([]);
  });

  it("uses <label> only where it labels a control", () => {
    const isControl = (e) => ["input", "select", "textarea"].includes(e.tag);
    const wrapping = new Set(all.filter(isControl).map((c) => c.label).filter(Boolean));
    const idle = all.filter((e) => e.tag === "label" && !e.attrs.for && !wrapping.has(e.node));
    expect(idle.map((e) => e.node.childNodes[0]?.value?.trim())).toEqual([]);
  });

  it("points every label[for] at an id that exists", () => {
    expect([...labelled].filter((id) => !ids.has(id))).toEqual([]);
  });
});
