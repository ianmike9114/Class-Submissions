// Reads "Week 5 Day 1" style topic names and puts them in teaching order.
// Used by both dashboards for sections with `autoOrder` on. No Firebase here.

const WEEK = /\bweeks?\s*(\d+)/i;
const DAY = /\bdays?\s*(\d+)/i;

export function parseTopic(name) {
  if (typeof name !== "string") return null;
  const week = WEEK.exec(name);
  if (!week) return null;
  const day = DAY.exec(name);
  return { week: Number(week[1]), day: day ? Number(day[1]) : null };
}

const textOnly = (list) => (Array.isArray(list) ? list : []).filter((n) => typeof n === "string" && n);

// Every input name once: weeks, then days; unnumbered names after the weeks;
// "General" last. Ties keep the managed list's order, then input order.
export function sortTopics(names, managed = []) {
  const order = textOnly(managed);
  return [...new Set(textOnly(names))]
    .map((name, i) => {
      const p = parseTopic(name);
      const at = order.indexOf(name);
      return {
        name,
        key: [
          name === "General" ? 1 : 0,
          p ? p.week : Number.MAX_SAFE_INTEGER,
          p && p.day !== null ? p.day : -1,
          at === -1 ? order.length : at,
          i,
        ],
      };
    })
    .sort((a, b) => {
      const d = a.key.findIndex((v, i) => v !== b.key[i]);
      return d === -1 ? 0 : a.key[d] - b.key[d];
    })
    .map((t) => t.name);
}

// The order both pages feed the sort, so names that tie (or are not in the
// managed list) match: oldest first post, then name. `dateOf` reads one post's
// createdAt (number, Firestore Timestamp or missing).
export function byFirstPost(postsByName, dateOf) {
  const first = new Map([...postsByName].map(([name, posts]) =>
    [name, Math.min(...posts.map((p) => { const t = dateOf(p); return Number(t?.toMillis ? t.toMillis() : t) || 0; }))]));
  return [...first.keys()].sort((a, b) => first.get(a) - first.get(b) || a.localeCompare(b));
}

export function weekGroups(names, managed = []) {
  const groups = [];
  for (const name of sortTopics(names, managed)) {
    const p = parseTopic(name);
    const week = p ? p.week : null;
    let group = groups[groups.length - 1];
    if (!group || group.week !== week) groups.push(group = { week, topics: [] });
    group.topics.push({ name, day: p ? p.day : null });
  }
  return groups;
}

// One change to a section's stored topic list, by name (never by position, so
// it still works on a list another writer changed). Returns a new array.
export function applyTopicOp(topics, op) {
  const list = Array.isArray(topics) ? topics.slice() : [];
  const at = list.indexOf(op.name);
  if (op.type === "add" && op.name && at === -1) list.push(op.name);
  if (at === -1) return list;
  if (op.type === "delete") list.splice(at, 1);
  if (op.type === "rename" && op.to && !list.includes(op.to)) list[at] = op.to;
  if (op.type === "move") {
    const to = at + op.dir;
    if (to >= 0 && to < list.length) [list[at], list[to]] = [list[to], list[at]];
  }
  return list;
}
