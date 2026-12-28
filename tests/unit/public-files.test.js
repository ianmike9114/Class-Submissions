// The repo root is served as-is by Vercel (.vercelignore) and by the GitHub Pages
// copy (_config.yml exclude). Every tracked file must be public or hidden by BOTH.
// A new site folder goes in PUBLIC below; a new internal file goes in both lists.
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (file) => readFileSync(root + file, "utf8");
const git = (...args) =>
  execFileSync("git", ["-C", root, "ls-files", "-z", ...args], { encoding: "utf8" })
    .split("\0").filter(Boolean);

const PUBLIC = [
  "index.html", "student.html", "teacher.html", "sw.js", "manifest.webmanifest", "version.json",
  "js/", "css/", "icons/", "data/", "assets/",
];
const isPublic = (f) => PUBLIC.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p));

// Vercel needs these to configure the deploy, and it does not serve them.
const VERCEL_KEEPS = ["vercel.json", ".vercelignore"];

// _config.yml is listed by name so it is checked before its first commit too.
const files = [...new Set([...git(), "_config.yml"])];

// .vercelignore uses gitignore syntax, so let git itself do the matching.
const ignoreArgs = ["--ignored", "--exclude-from=.vercelignore"];
const vercelHidden = new Set([
  ...git("--cached", ...ignoreArgs),
  ...git("--others", ...ignoreArgs, "--", "_config.yml"),
]);

// Jekyll 3.10 (GitHub Pages), lib/jekyll/entry_filter.rb: walking down the tree it
// drops names starting with . _ # ~ and any "/path" that an exclude entry matches
// as an fnmatch glob (where * also crosses "/") or as a plain string prefix.
function jekyllExclude() {
  const block = /^exclude:[ \t]*\r?\n((?:[ \t]+-.*\r?\n?|[ \t]*#.*\r?\n?)+)/m.exec(read("_config.yml"));
  if (!block) throw new Error("_config.yml has no exclude: list");
  return [...block[1].matchAll(/^[ \t]+-[ \t]+["']?([^"'\r\n#]+?)["']?[ \t]*$/gm)].map((m) => m[1]);
}
function pagesHides(file, patterns) {
  const globs = patterns.map((p) => ({
    prefix: "/" + p,
    regex: new RegExp("^/" + p.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*") + "$"),
  }));
  const parts = file.split("/");
  return parts.some((name, i) => {
    const path = "/" + parts.slice(0, i + 1).join("/");
    return /^[._#~]|~$/.test(name) || globs.some((g) => g.regex.test(path) || path.startsWith(g.prefix));
  });
}

describe("files served by Vercel and GitHub Pages", () => {
  it("hides every non-public file from Vercel", () => {
    const exposed = files.filter((f) => !isPublic(f) && !VERCEL_KEEPS.includes(f) && !vercelHidden.has(f));
    expect(exposed).toEqual([]);
  });

  it("hides every non-public file from GitHub Pages", () => {
    const patterns = jekyllExclude();
    expect(files.filter((f) => !isPublic(f) && !pagesHides(f, patterns))).toEqual([]);
  });

  it("keeps every public file on both", () => {
    const patterns = jekyllExclude();
    const site = files.filter(isPublic);
    expect(site).toContain("assets/accomplishment-report-official.docx");
    expect(site.filter((f) => vercelHidden.has(f))).toEqual([]);
    expect(site.filter((f) => pagesHides(f, patterns))).toEqual([]);
  });

  it("leaves vercel.json for Vercel to read", () => {
    expect(vercelHidden.has("vercel.json")).toBe(false);
  });

  it("keeps the lms-agent private and output folders off Vercel by name", () => {
    const lines = read(".vercelignore").split(/\r?\n/);
    expect(lines).toContain("tools/lms-agent/private/");
    expect(lines).toContain("tools/lms-agent/out/");
  });

  it("has no public file that Jekyll would rewrite (front matter)", () => {
    expect(files.filter((f) => isPublic(f) && /^\uFEFF?---\s*\r?\n/.test(read(f)))).toEqual([]);
  });
});
