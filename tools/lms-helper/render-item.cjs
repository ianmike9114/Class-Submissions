// Builds the .docx files with the module app's own builders, in a separate
// process without keys:  node render-item.cjs <app folder> <input.json> <out folder>
// input: {kind, meta, learner, full}. `learner` has no answer fields, and it is
// the only thing the learner file is built from.
const { readFileSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

async function main() {
  const [app, input, out] = process.argv.slice(2);
  const { kind, meta, learner, full } = JSON.parse(readFileSync(input, "utf8"));
  const load = (name) => require(resolve(app, "main", name));
  const save = (name, buffer) => writeFileSync(join(out, name), buffer);
  if (kind === "performance") {
    save("learner.docx", await load("performance-task-docx-builder.js").buildPerformanceTaskSheet(learner, meta));
    return;
  }
  const builder = load("docx-builder.js");
  const build = kind === "module" ? builder.buildLearnerPacket : builder.buildWorksheet;
  save("learner.docx", await build(learner, meta));
  save("key.docx", await builder.buildAnswerKeyDoc(full, meta));
}

main().catch((e) => { console.error(e.message); process.exit(1); });
