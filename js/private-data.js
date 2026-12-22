// Class lists, join codes and quiz questions are kept in owner-only records
// (classPrivate/{sectionId}, quizItems/{assignmentId}; names for the join
// picker on joinCodes/{code}). Records not moved yet still carry the old
// fields, so every reader here takes the new place first and falls back to the
// old one. Pure helpers (no DOM, no Firestore), shared by the pages and
// tools/lms-agent/move-private-data.mjs.

// Sections saved before gender tracking hold a plain string[] list.
export function rosterNames(roster) {
  return (roster || []).map((r) => (typeof r === "string" ? r : r.name));
}

export function rosterEntries(roster) {
  return (roster || []).map((r) =>
    typeof r === "string" ? { name: r.toUpperCase(), gender: "" } : { ...r, name: (r.name || "").toUpperCase() });
}

// A section as the teacher page uses it: its doc plus joinCode and roster.
export function mergeSection(section, priv) {
  return {
    ...section,
    joinCode: priv?.joinCode ?? section?.joinCode ?? "",
    roster: priv?.roster ?? section?.roster ?? [],
  };
}

// Names offered to a student joining by code.
export function pickNames(pointer, section) {
  return Array.isArray(pointer?.names) ? pointer.names : rosterNames(section?.roster);
}

export function quizCount(a) {
  return a?.quiz?.questions?.length ?? a?.quiz?.questionCount ?? 0;
}

// An assignment without its quiz questions (same object if it has none).
export function publicAssignment(a) {
  if (!a?.quiz || !("questions" in a.quiz)) return a;
  const { questions, ...quiz } = a.quiz;
  return { ...a, quiz: { ...quiz, questionCount: questions?.length || 0 } };
}

// Could a student who started at startedAtMs still be answering? Allows ten
// minutes beyond the time limit and its grace.
export function attemptRunning(startedAtMs, quiz, now) {
  const total = quiz?.questions?.length ?? quiz?.questionCount ?? 0;
  const items = quiz?.drawCount && quiz.drawCount < total ? quiz.drawCount : total;
  return now - startedAtMs < (items * (quiz?.secondsPerItem || 60) + 660) * 1000;
}
