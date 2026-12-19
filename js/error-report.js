// Browser error reporter: page errors are saved to the clientErrors collection,
// which only super admins can read (teacher.html Settings -> Error inbox).
// It must never throw, never show anything, and write nothing when signed out.
// Firebase is imported lazily so the pure helpers can be unit tested in Node.

const MAX_PER_PAGE = 5;
const SEEN_KEY = "lms.errorsSeen";
// Field limits: keep in step with match /clientErrors in firestore.rules.
const LIMITS = { message: 500, stack: 2000, page: 300, source: 300, userAgent: 300, role: 50, appVersion: 50 };
const EXTENSION = /(chrome|moz)-extension:\/\//;

const keyOf = (r) => `${r.message}|${r.source || ""}`;

// state = { count: reports sent by this page load, seen: keys sent by this tab }
export function shouldReport(report, state) {
  const { message, source = "", stack = "" } = report;
  if (!message) return false;
  if (message === "Script error." && !source) return false;
  if (message.includes("ResizeObserver loop")) return false;
  if (EXTENSION.test(source) || EXTENSION.test(stack)) return false;
  return state.count < MAX_PER_PAGE && !state.seen.includes(keyOf(report));
}

// Only non-empty fields come out: the rules reject null.
export function trimReport(raw) {
  const out = {};
  for (const [field, max] of Object.entries(LIMITS)) {
    let value = raw[field];
    if (value === undefined || value === null || value === "") continue;
    value = String(value);
    // Query strings and hashes can carry sign-in links and join codes.
    // A query may hold unencoded ':' or '/', so drop all of it; a stack keeps
    // only a trailing :line:col (and the closing bracket).
    if (field === "source") value = value.split(/[?#]/)[0];
    if (field === "stack") value = value.replace(/(https?:\/\/[^\s?#)]+)[?#]\S*?((?::\d+){0,2}\)?)(?=\s|$)/g, "$1$2");
    out[field] = value.slice(0, max);
  }
  for (const field of ["line", "col"]) if (Number.isInteger(raw[field])) out[field] = raw[field];
  return out;
}

export function createReporter({ send, getUser, storage }) {
  let count = 0;
  let seen = [];
  return async function report(raw) {
    try {
      const user = await getUser();
      if (!user) return;
      const clean = trimReport(raw);
      try { seen = JSON.parse(storage.getItem(SEEN_KEY)) || seen; } catch { /* storage blocked */ }
      if (!shouldReport(clean, { count, seen })) return;
      count++;
      seen = [...seen, keyOf(clean)].slice(-50);
      try { storage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch { /* storage blocked */ }
      await send({ ...clean, uid: user.uid, email: user.email });
    } catch { /* the reporter stays silent */ }
  };
}

export function initErrorReport({ page, role } = {}) {
  // The running version, read once at load (same file as the stale-page check).
  const appVersion = fetch("version.json", { cache: "no-store" })
    .then((r) => r.json()).then((j) => j.v).catch(() => undefined);
  const config = () => import("./firebase-config.js");
  const report = createReporter({
    storage: {
      getItem: (k) => sessionStorage.getItem(k),
      setItem: (k, v) => sessionStorage.setItem(k, v),
    },
    async getUser() {
      const { auth } = await config();
      await auth.authStateReady(); // errors during start-up wait for the session
      return auth.currentUser;
    },
    async send(data) {
      const { db } = await config();
      const { collection, addDoc, serverTimestamp } = await import("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js");
      await addDoc(collection(db, "clientErrors"), { ...data, createdAt: serverTimestamp() });
    },
  });
  const capture = async (raw) => report({ ...raw, page, role, userAgent: navigator.userAgent, appVersion: await appVersion });

  window.addEventListener("error", (e) => {
    capture({ message: String(e.message || ""), stack: e.error?.stack, source: e.filename, line: e.lineno, col: e.colno });
  });
  window.addEventListener("unhandledrejection", (e) => {
    const reason = e.reason;
    capture({ message: String(reason?.message || reason || ""), stack: reason?.stack });
  });
}
