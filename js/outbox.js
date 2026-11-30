// Offline submit outbox (see docs/design-notes/offline-submit.md).
//
// A student who presses Submit with no (or weak) internet gets their work
// saved HERE, in IndexedDB on the phone, and js/student.js's flushOutbox()
// sends it when the connection returns. The outbox entry is the source of
// truth until Firestore confirms the write; it is deleted only after that.
//
// IndexedDB, not localStorage: a submission can hold up to 15 base64 photos
// (~720k chars), and localStorage's ~5 MB cap would fill after a few.
// One item per submission doc id (`${assignmentId}_${uid}`), so a resend
// always lands on the same doc and can never make a duplicate.

const DB_NAME = "lms-offline";
const STORE = "outbox";

let dbPromise = null;

function openDb(idb = globalThis.indexedDB) {
  if (!idb) return Promise.reject(new Error("This browser can't save work offline."));
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = idb.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((err) => { dbPromise = null; throw err; });
  }
  return dbPromise;
}

async function run(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("Saving on this phone was cancelled."));
  });
}

export const outboxPut = (item) => run("readwrite", (s) => s.put(item));
export const outboxDelete = (id) => run("readwrite", (s) => s.delete(id));
export const outboxGet = (id) => run("readonly", (s) => s.get(id));

// Items for one signed-in user only: on a shared phone, student A's saved
// work must never be sent (or shown) under student B's account.
export async function outboxList(uid) {
  const all = (await run("readonly", (s) => s.getAll())) || [];
  return all.filter((it) => it && it.uid === uid);
}

// Read failures (private mode, storage blocked) mean "nothing queued" for the
// renderer - the page must still load.
export async function outboxMap(uid) {
  try {
    return new Map((await outboxList(uid)).map((it) => [it.assignmentId, it]));
  } catch (err) {
    console.warn("outbox read failed:", err);
    return new Map();
  }
}

// Ask the browser not to clear our storage when the phone is low on space.
// Safari also deletes site data after 7 days without a visit unless the page
// is installed to the Home Screen - the student page shows a tip for that.
export function requestPersistentStorage() {
  try { navigator.storage?.persist?.().catch(() => {}); } catch { /* not supported */ }
}

// ---- pure helpers (unit-tested in tests/unit/outbox.test.js) ----

export const SEND_TIMEOUT_MS = 20000;
// "unauthenticated": the sign-in token can lag a reconnect by a few seconds.
const RETRY_CODES = new Set(["unavailable", "timeout", "deadline-exceeded", "resource-exhausted", "aborted", "internal", "cancelled", "unknown", "unauthenticated"]);

// "retry": the network or server was the problem, keep the item and try later.
// "permanent": the server said no (rules, already graded, bad data) - retrying
// would fail forever, so the item is marked failed and shown to the student.
export function classifySendError(err) {
  if (!err) return "retry";
  if (err.stateChanged) return "permanent";
  if (err.code && RETRY_CODES.has(err.code)) return "retry";
  if (err.code) return "permanent"; // permission-denied, invalid-argument, not-found, ...
  return "retry"; // plain network errors carry no Firestore code
}

// 15s, 30s, 1m, 2m, 4m, then every 5 minutes while the page stays open.
export function backoffMs(attempts) {
  return Math.min(15000 * 2 ** Math.max(0, attempts - 1), 5 * 60 * 1000);
}

export function withSendTimeout(promise, ms = SEND_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error("No answer from the server yet.");
      e.code = "timeout";
      reject(e);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Teacher-side badge rule: show "Saved offline" only while the offline-synced
// copy is the latest one. A later online edit sets a newer submittedAt (press
// time, ms) than the old syncedAt, so a stale badge hides itself.
export function showOfflineBadge(s) {
  if (!s || !s.savedOffline) return false;
  const synced = tsMillis(s.syncedAt);
  if (!synced) return false;
  return !(Number(s.submittedAt) > synced + 60 * 1000);
}

// Firestore Timestamp, a cached JSON copy of one ({seconds}), or ms -> ms.
export function tsMillis(t) {
  if (!t) return 0;
  if (typeof t.toMillis === "function") return t.toMillis();
  if (typeof t.seconds === "number") return t.seconds * 1000;
  const n = Number(t);
  return Number.isFinite(n) ? n : 0;
}
