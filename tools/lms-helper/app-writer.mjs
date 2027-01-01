// Writes a module with the module app's own generator (Groq, with Gemini as
// its backup) instead of Claude. Only the topic and class details are sent.
const kindOf = (message) => {
  if (/429|413|rate.?limit|quota|RESOURCE_EXHAUSTED|TPD|TPM/i.test(message)) return "writerLimit";
  if (/api.?key|401|403/i.test(message)) return "writerKey";
  return "writerFailed";
};

export async function writeWithApp(app, keys, { day, cfg, plan, note }, timeoutMs = 15 * 60000) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, kind: "writerSlow" }), timeoutMs); });
  const write = (async () => {
    const { data } = await app.module.generateModule({
      subject: cfg.subject, learningArea: cfg.learningArea, gradeLevel: cfg.gradeLevel,
      term: plan.term, weekNumber: day.week, moduleNumber: day.week, topic: day.topic,
      referenceText: [
        `This module is for one day only (Week ${day.week}, Day ${day.day}).`,
        "Do not include pictures or visualAid. Never write out answers in any paragraph, direction or callout.",
        `Competency: ${day.competency || "(none)"}`,
        `Teacher's note: ${note || "(none)"}`,
      ].join("\n"),
      groqApiKey: keys.groqApiKeys[0] || "", groqApiKeys: keys.groqApiKeys, geminiApiKey: keys.geminiApiKey,
    });
    return { ok: true, data };
  })().catch((e) => ({ ok: false, kind: kindOf(String(e?.message)) }));
  try {
    return await Promise.race([write, late]);
  } finally {
    clearTimeout(timer);
  }
}
