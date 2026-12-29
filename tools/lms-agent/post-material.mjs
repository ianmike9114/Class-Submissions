// Create a "material" or a submittable "assignment" doc exactly as js/teacher.js:3652-3695 does,
// then touchSection(). A material has no submit button; an assignment does.
// A post's lesson is also added to sections/{id}.topics, so it sorts like a hand-made one.
import { FieldValue } from "firebase-admin/firestore";
import { keyFileIds, keyItems, loadKeyFile, postLeak, saveKey } from "./answer-key.mjs";
import { db, assertOwned, OWNER_EMAIL, parseArgs, isMain } from "./admin.mjs";
import { touchSection } from "./touch.mjs";
import { parseTopic } from "../../js/topic-order.js";

const COMPONENTS = ["written", "performance"];
const FILE_TYPES = ["document", "code", "image", "video"];
const addTopic = (section, topic) => db.collection("sections").doc(section).update({ topics: FieldValue.arrayUnion(topic) });

// The day card a post belongs to: its id, or "Week N Day M".
async function findPlanDay(section, wanted) {
  const snap = await db.collection("lessonPlans").doc(section).get();
  if (!snap.exists) throw new Error(`Section ${section} has no lesson plan yet. Nothing was posted.`);
  const plan = assertOwned(snap.data(), `lesson plan ${section}`);
  const named = parseTopic(wanted);
  const day = (plan.days || []).find((d) => d.id === wanted || (named && d.week === named.week && d.day === named.day));
  if (!day) throw new Error(`"${wanted}" is not in the lesson plan. Nothing was posted.`);
  return day;
}

export async function postMaterial({
  section, title, link, lesson = "", instructions = "", allowDownload = false, protectFile = false,
  kind = "material", points, component = "written", due = "", fileTypes = "document",
  rubricLink = "", uploadLink = "", dryRun = false,
  answerKey = "", noAnswerKey = false, saveKeyImpl = saveKey, addTopicImpl = addTopic, planDay = "",
  id = "", // the planner helper only: the job id, so a repeat cannot add a second post
}) {
  if (!section || !title || !link) throw new Error("--section, --title and --link are required.");
  if (kind !== "material" && kind !== "assignment") throw new Error("--kind must be material or assignment.");
  const secSnap = await db.collection("sections").doc(section).get();
  if (!secSnap.exists) throw new Error(`Section ${section} not found.`);
  // The helper takes a class with no ownerEmail as the owner's, as the rules do.
  const sec = assertOwned(id ? { ownerEmail: OWNER_EMAIL, ...secSnap.data() } : secSnap.data(), `section ${section}`);
  if (!sec.subjectId) throw new Error("Section has no subjectId.");
  // Same field set the site writes for a material (graded fields omitted on purpose).
  const base = {
    subjectId: sec.subjectId,
    sectionId: section,
    title: String(title).trim(),
    type: kind,
    lesson: String(lesson || "").trim(),
    instructions: String(instructions || "").trim(),
    instructionsLink: String(link).trim(),
    allowDownload: !!allowDownload,
    protectFile: !!protectFile,
    createdAt: Date.now(),
    ownerEmail: OWNER_EMAIL,
  };
  let payload = base;
  if (kind === "assignment") {
    const total = Number(points);
    if (!Number.isFinite(total) || total <= 0) throw new Error("--points (a number above 0) is required for an assignment.");
    if (!COMPONENTS.includes(component)) throw new Error(`--component must be one of: ${COMPONENTS.join(", ")}.`);
    if (!FILE_TYPES.includes(fileTypes)) throw new Error(`--file-types must be one of: ${FILE_TYPES.join(", ")}.`);
    if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw new Error("--due must look like 2026-11-20.");
    payload = {
      ...base,
      uploadFolderLink: String(uploadLink || "").trim(),
      component,
      dueDate: due || "",
      allowedFileTypes: fileTypes,
      totalPoints: total,
      rubricReferenceLink: String(rubricLink || "").trim(),
    };
  }
  // The answer key is checked before any write and never becomes part of the payload.
  let key = null;
  if (kind === "assignment") {
    if (!answerKey === !noAnswerKey) throw new Error("An assignment needs --answer-key <key.json>, or --no-answer-key to post without one.");
    if (answerKey) key = loadKeyFile(answerKey);
  } else if (answerKey) throw new Error("--answer-key is only for --kind assignment.");
  const leak = postLeak({ link, rubricLink, uploadLink, title, lesson, instructions }, key, keyFileIds());
  if (leak) throw new Error(`Refusing to post: ${leak}. Students must not get the answer key.`);
  const keyCount = key ? keyItems(key).length : null;
  const newTopic = base.lesson && !(sec.topics || []).includes(base.lesson) ? base.lesson : "";
  let planDayLabel = "";
  if (planDay) {
    const day = await findPlanDay(section, String(planDay).trim());
    payload.planDay = day.id;
    planDayLabel = `Week ${day.week} Day ${day.day}`;
  }
  if (dryRun) return { dryRun: true, payload, keyCount, newTopic, planDayLabel };
  const posted = db.collection("assignments");
  const ref = id ? posted.doc(id) : posted.doc();
  let existed = false;
  try {
    await ref.create(payload);
  } catch (e) {
    if (!id || e.code !== 6) throw e; // 6 = already there
    const old = (await ref.get()).data();
    if (old.ownerEmail !== OWNER_EMAIL || old.sectionId !== section || old.planDay !== payload.planDay) {
      throw new Error(`Post id ${id} is already used by another post. Nothing was changed.`);
    }
    existed = true; // carry on: the key, topic and markers may still be missing
  }
  let keyError = null;
  if (key) { try { saveKeyImpl(ref.id, key, { title: payload.title }); } catch (e) { keyError = e; } }
  let topicError = null;
  if (base.lesson) { try { await addTopicImpl(section, base.lesson); } catch (e) { topicError = e; } }
  await touchSection(section, { changed: [ref.id] });
  if (keyError || topicError) {
    const failed = [
      keyError && `The answer key was not saved (${keyError.message}). Save it alone:\n  node tools/lms-agent/answer-key.mjs --save "${answerKey}" --assignment ${ref.id}`,
      topicError && `The topic "${base.lesson}" was not added to the section's list (${topicError.message}). Add it on the teacher page, under Topics.`,
    ].filter(Boolean);
    throw new Error(`The ${kind} WAS posted (doc id ${ref.id}). Do NOT post it again.\n${failed.join("\n")}`);
  }
  return { id: ref.id, payload, keyCount, newTopic, planDayLabel, ...(existed && { existed }) };
}

if (isMain(import.meta.url)) {
  const a = parseArgs();
  const str = (v) => (v === true || v === undefined ? "" : String(v));
  try {
    if (a["plan-day"] === true) throw new Error('--plan-day needs a day, for example --plan-day "Week 1 Day 3". Nothing was posted.');
    const r = await postMaterial({
      section: a.section, title: a.title, link: a.link, lesson: str(a.lesson), instructions: str(a.instructions),
      allowDownload: !!a["allow-download"], protectFile: !!a["protect-file"],
      kind: a.kind ? String(a.kind) : "material", points: a.points, component: a.component ? String(a.component) : "written",
      due: str(a.due), fileTypes: a["file-types"] ? String(a["file-types"]) : "document",
      rubricLink: str(a["rubric-link"]), uploadLink: str(a["upload-link"]), dryRun: !!a["dry-run"],
      answerKey: str(a["answer-key"]), noAnswerKey: !!a["no-answer-key"], planDay: str(a["plan-day"]),
    });
    console.log(r.dryRun ? "DRY RUN (nothing written):\n" + JSON.stringify(r.payload, null, 2) : `Posted ${r.payload.type}. Doc id: ${r.id}`);
    if (r.planDayLabel) console.log(`Plan day: ${r.planDayLabel}.`);
    if (r.newTopic) console.log(`Topic: ${r.dryRun ? "would add" : "added"} "${r.newTopic}" to the section's list.`);
    if (r.keyCount) console.log(`Answer key: ${r.dryRun ? "will be saved" : "saved"} privately, ${r.keyCount} items, not posted.`);
    else if (r.payload.type === "assignment") console.log("Answer key: none for this assignment.");
  } catch (e) { console.error(e.message); process.exit(1); }
}
