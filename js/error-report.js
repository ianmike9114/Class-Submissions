// Browser error reporter: page errors and failed dashboard loads are saved to the
// clientErrors collection, which only super admins can read (teacher.html
// Settings -> Error inbox).
// It must never throw, never show anything, and write nothing when signed out.
// Firebase is imported lazily so the pure helpers can be unit tested in Node.

const MAX_PER_PAGE = 5;
const SEEN_KEY = "lms.errorsSeen";
// Field limits: keep in step with match /clientErrors in firestore.rules.
const LIMITS = { message: 500, stack: 2000, page: 300, source: 300, userAgent: 300, role: 50, appVersion: 50 };
const EXTENSION = /(chrome|moz)-extension:\/\//;
// Failed loads wait here until the database takes them (see createReporter).
const QUEUE_KEY = "lms.loadErrors";
const QUEUE_MAX = 5;
const QUEUE_DAYS = 7;
const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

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

function loadFailure(err) {
  const message = String(err?.message || err || "");
  const code = err?.code || (/Taking too long|timed out/i.test(message) ? "timeout" : err?.name || "unknown");
  return { message: `Dashboard load failed [${code}]: ${message}`, stack: err?.stack };
}

// A report sent after its page load says when it really happened.
function sentLate(message, at) {
  const when = new Date(at).toLocaleString("en-PH", { timeZone: "Asia/Manila" });
  return message.replace("]:", `] (happened ${when}, sent late):`).slice(0, LIMITS.message);
}

export function createReporter({ send, getUser, storage, queueStorage, online = () => true, now = Date.now }) {
  let count = 0;
  let seen = [];
  let memoryQueue = [];
  let blocked = false;
  const fresh = new Set(); // queued by this page load
  const inFlight = new Set(); // offline, addDoc stays pending instead of failing

  function readSeen() {
    try { seen = JSON.parse(storage.getItem(SEEN_KEY)) || seen; } catch { /* storage blocked */ }
  }
  function markSeen(report) {
    seen = [...seen, keyOf(report)].slice(-50);
    try { storage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch { /* storage blocked */ }
  }
  function readQueue() {
    if (!blocked) {
      try { memoryQueue = JSON.parse(queueStorage.getItem(QUEUE_KEY)) || []; } catch { blocked = true; }
    }
    return memoryQueue.filter((e) => now() - e.at <= QUEUE_DAYS * 24 * 60 * 60 * 1000);
  }
  function writeQueue(queue) {
    memoryQueue = queue;
    try { queueStorage.setItem(QUEUE_KEY, JSON.stringify(queue)); } catch { blocked = true; }
  }

  async function sendQueued(entry, user) {
    const late = !fresh.has(entry.id) || now() - entry.at > 60000;
    const message = late ? sentLate(entry.report.message, entry.at) : entry.report.message;
    count++;
    inFlight.add(entry.id);
    try {
      await send({ ...entry.report, message, uid: user.uid, email: user.email });
      markSeen(entry.report);
      writeQueue(readQueue().filter((e) => e.id !== entry.id));
    } finally {
      inFlight.delete(entry.id);
    }
  }

  const report = async function report(raw) {
    try {
      const user = await getUser();
      if (!user) return;
      const clean = trimReport(raw);
      readSeen();
      if (!shouldReport(clean, { count, seen })) return;
      count++;
      markSeen(clean);
      await send({ ...clean, uid: user.uid, email: user.email });
    } catch { /* the reporter stays silent */ }
  };

  // Sends what is waiting, but only the signed-in user's own: school phones are shared.
  report.flush = async () => {
    try {
      const queue = readQueue();
      writeQueue(queue); // drops expired entries
      if (!queue.length || !online()) return;
      const user = await getUser();
      if (!user) return;
      const mine = readQueue().filter((e) => e.uid === user.uid && !inFlight.has(e.id));
      await Promise.allSettled(mine.slice(0, Math.max(0, MAX_PER_PAGE - count)).map((e) => sendQueued(e, user)));
    } catch { /* the reporter stays silent */ }
  };

  // Stored before sending: when the database or network is down the write cannot
  // land now. Only the uid is stored, never an email or name.
  report.loadFailed = async (err, context) => {
    try {
      const user = await getUser();
      if (!user) return;
      const clean = trimReport({ ...context, ...loadFailure(err) });
      for (const field of ["message", "stack"]) {
        if (clean[field]) clean[field] = clean[field].replace(EMAIL, "[email]").slice(0, LIMITS[field]);
      }
      readSeen();
      if (seen.includes(keyOf(clean))) return;
      const queue = readQueue();
      if (!queue.some((e) => e.uid === user.uid && e.report.message === clean.message)) {
        const entry = { id: `${now()}-${Math.random().toString(36).slice(2)}`, uid: user.uid, at: now(), report: clean };
        fresh.add(entry.id);
        writeQueue([...queue, entry].slice(-QUEUE_MAX));
      }
      await report.flush();
    } catch { /* the reporter stays silent */ }
  };

  return report;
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
    queueStorage: {
      getItem: (k) => localStorage.getItem(k),
      setItem: (k, v) => localStorage.setItem(k, v),
    },
    online: () => navigator.onLine !== false,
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
  // Dispatched by showConnectionError in student.js and teacher.js: a caught
  // load failure never reaches the two listeners above.
  window.addEventListener("lms:load-error", async (e) => {
    // version.json may still be hanging on a weak signal; do not wait for it.
    const version = await Promise.race([appVersion, new Promise((r) => setTimeout(r, 2000))]);
    report.loadFailed(e.detail, { page, role, userAgent: navigator.userAgent, appVersion: version });
  });
  window.addEventListener("online", () => report.flush());
  // The login page redirects at once, which could cut a send in half.
  if (page !== "index") report.flush();
}
