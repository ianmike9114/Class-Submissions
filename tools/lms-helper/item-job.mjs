// The two halves of a makeItem job. `makeItem` writes the files into a private
// Drive folder for this job and builds the preview. `sendItem` runs only after
// ian approves it: it copies the learner PDF to the class folder, then posts
// with the job id as the post id. Neither ever shares the key or a .docx.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { promisify } from "node:util";
import { db } from "../lms-agent/admin.mjs";
import { answerKeyPath, keyFileIds, loadKey, postLeak, recordKeyFile, saveKey } from "../lms-agent/answer-key.mjs";
import { convertToPdf, fill, loadLayout, normalizeDriveLink } from "../lms-agent/drive-upload.mjs";
import { postMaterial } from "../lms-agent/post-material.mjs";
import { loadApp, makeFiles, renderFiles } from "./make-item.mjs";
import { runClaude } from "./claude.mjs";
import { loadSettings, loadWriter } from "./settings.mjs";

const run = promisify(execFile);
const defaults = () => ({
  run: runClaude, render: renderFiles, exec: run, convert: convertToPdf, layout: loadLayout(),
  app: loadApp(), settings: loadSettings, writer: loadWriter,
});

const KINDS = {
  module: { label: "Module", component: "written", instructions: "Read the module, then answer the worksheet (Part I and Part II) on your answer sheet. Submit a clear photo of it or a Google Doc link." },
  written: { label: "Written Work", component: "written", instructions: "Answer the worksheet (Part I and Part II) on your answer sheet. Submit a clear photo of it or a Google Doc link." },
  performance: { label: "Performance Task", component: "performance", instructions: "Read the task sheet and do the task on your own. Submit your output as the sheet says." },
};
const dateText = (iso, options) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", ...options });
const md5 = (file) => createHash("md5").update(readFileSync(file)).digest("hex");
const viewLink = (id) => `https://drive.google.com/file/d/${id}/view`;

async function hasRclone(exec) {
  try { await exec("rclone", ["version"]); return true; }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

// The id and MD5 Drive reports for one file, or null.
async function remoteFile(exec, path) {
  const item = JSON.parse(String((await exec("rclone", ["lsjson", "--hash", path])).stdout))[0];
  const hash = item?.Hashes?.md5 || item?.Hashes?.MD5;
  return item?.ID && hash ? { id: item.ID, md5: hash } : null;
}

// Copies one file into a folder and confirms Drive holds the same bytes.
async function upload(exec, file, dir) {
  await exec("rclone", ["copy", file, dir]);
  const there = await remoteFile(exec, `${dir}/${basename(file)}`);
  return there?.md5 === md5(file) ? there : null;
}

const rubricText = (task) => (task.rubric
  ? task.rubric.criteria.map((c) => `${c.name}: ${c.descriptors.map((d, i) => `${task.rubric.levels[i].points} ${d}`).join("; ")}`).join("\n")
  : "");

function chatMessage({ subject, label, lesson, topic, instructions, points, due }) {
  return [
    `📚 ${subject}: ${label} (${lesson}) is now posted!`,
    `Topic: ${topic}`,
    "",
    instructions,
    points > 0 ? `Points: ${points}` : "",
    points > 0 && due ? `Due: ${dateText(due, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}` : "",
    "",
    "Open it on our Class Submissions LMS.",
  ].filter((line, i, all) => line || all[i - 1]).join("\n");
}

export function makeItem(over = {}) {
  const use = { ...defaults(), ...over };
  return async (job, { dir, at }) => {
    const plan = (await db.collection("lessonPlans").doc(job.sectionId).get()).data();
    const section = (await db.collection("sections").doc(job.sectionId).get()).data();
    const cfg = use.settings(job.sectionId);
    if (!(await hasRclone(use.exec))) return { needs: "noRclone" };
    const made = await makeFiles(job, { dir, at }, { run: use.run, render: use.render, app: use.app, cfg, plan, writer: use.writer() });
    if (made.needs) return made;
    const { day, data, key, points } = made;
    const { kind, dueDate } = job.params;
    const { label, component } = KINDS[kind];
    // Reading only: there is no Submit button, so nothing may ask for one.
    const instructions = points > 0 ? KINDS[kind].instructions : "Read the module before our next class.";
    const lesson = `Week ${day.week} Day ${day.day}`;
    const title = kind === "performance" ? String(data.title).trim() : `${label} ${day.week}.${day.day}: ${day.topic}`;
    const classDir = fill(use.layout.studentPath, {
      term: plan.term, sy: plan.schoolYear, class: cfg.classFolder,
      folder: day.date ? dateText(day.date, { month: "long", day: "numeric", year: "numeric" }) : lesson,
    });
    const jobDir = `${use.layout.remote}:${fill(use.layout.jobPath, { job: job.id })}`;

    const pdf = await use.convert(made.learnerFile, use.exec);
    const learner = await upload(use.exec, pdf, jobDir);
    if (!learner || !(await upload(use.exec, made.learnerFile, jobDir))) return { needs: "drive" };
    if (made.keyFile) {
      const there = await upload(use.exec, made.keyFile, jobDir);
      if (!there) return { needs: "drive" };
      recordKeyFile({ id: there.id, file: basename(made.keyFile) });
    }
    // The post id is the job id, so the checker finds the key under it.
    const hasKey = !!key && points > 0;
    if (hasKey) saveKey(job.id, key, { title });
    at("uploaded");

    const rubric = rubricText(data);
    const message = chatMessage({ subject: cfg.subject, label, lesson, topic: day.topic, instructions, points, due: dueDate });
    const file = { name: `${title} - W${day.week}D${day.day} - ${job.id.slice(0, 8)}.pdf`.replace(/[\/\\:*?"<>|]/g, "-"), md5: learner.md5, link: viewLink(learner.id) };
    const preview = {
      title, lesson, instructions, points, component, dueDate: points > 0 ? dueDate : "",
      fileTypes: job.params.taskType === "video" ? "video" : "document",
      section: String(section?.sectionName || ""), classDir, files: [file], rubric, message, hasKey,
      chatName: cfg.chatName, chatUrl: cfg.chatUrl,
      keyFolder: made.keyFile ? jobDir : "",
      warnings: kind !== "performance" && points > 0 && points !== 50 ? [`The worksheet has 50 items, but the points are ${points}.`] : [],
    };
    const leak = postLeak({ title, lesson, instructions, texts: [rubric, message, file.name], links: [file.link] }, key, keyFileIds());
    return leak ? { needs: "leak" } : { preview };
  };
}

export function sendItem(over = {}) {
  const use = { ...defaults(), ...over };
  return async (job, { at, save }) => {
    const p = job.preview;
    if (p.hasKey && !loadKey(job.id)) return { needs: "noKey" };
    const kind = p.points > 0 ? "assignment" : "material";
    const post = (link, dryRun) => postMaterial({
      section: job.sectionId, id: job.id, planDay: job.dayId, kind, link, dryRun,
      title: p.title, lesson: p.lesson, instructions: p.instructions,
      points: p.points, component: p.component, due: p.dueDate, fileTypes: p.fileTypes,
      answerKey: p.hasKey ? answerKeyPath(job.id) : "", noAnswerKey: kind === "assignment" && !p.hasKey,
    });
    // A deleted day or class must stop the job before any file is shared.
    await post(p.files[0].link, true);
    at("checked");

    let link = job.result?.link;
    if (!link) {
      if (!(await hasRclone(use.exec))) return { needs: "noRclone" };
      const [file] = p.files;
      const jobDir = `${use.layout.remote}:${fill(use.layout.jobPath, { job: job.id })}`;
      const source = `${jobDir}/learner.pdf`;
      if ((await remoteFile(use.exec, source))?.md5 !== file.md5) return { needs: "drive" };
      const target = `${use.layout.remote}:${p.classDir}/${file.name}`;
      await use.exec("rclone", ["copyto", source, target]);
      at("copied");
      if ((await remoteFile(use.exec, target))?.md5 !== file.md5) return { needs: "drive" };
      link = normalizeDriveLink(String((await use.exec("rclone", ["link", target])).stdout).trim());
      await save("files", { link });
    }
    at("files");
    await post(link, false);
    at("posted");
    await save("post", { postId: job.id });
    return { result: { postId: job.id, link } };
  };
}
