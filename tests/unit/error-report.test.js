import { describe, it, expect, vi } from "vitest";
import { shouldReport, trimReport, createReporter } from "../../js/error-report.js";

const empty = () => ({ count: 0, seen: [] });
const fakeStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};
const USER = { uid: "u1", email: "fake.student@test.com" };
const make = (over = {}) => {
  const send = vi.fn(async () => {});
  const report = createReporter({ send, getUser: async () => USER, storage: fakeStorage(), ...over });
  return { send, report };
};

describe("shouldReport (noise filter)", () => {
  it("accepts an ordinary error", () => {
    expect(shouldReport({ message: "x is not defined", source: "https://a/js/student.js" }, empty())).toBe(true);
  });
  it('ignores "Script error." only when it has no source', () => {
    expect(shouldReport({ message: "Script error." }, empty())).toBe(false);
    expect(shouldReport({ message: "Script error.", source: "https://a/x.js" }, empty())).toBe(true);
  });
  it("ignores ResizeObserver loop and empty messages", () => {
    expect(shouldReport({ message: "ResizeObserver loop limit exceeded" }, empty())).toBe(false);
    expect(shouldReport({ message: "" }, empty())).toBe(false);
  });
  it("ignores browser extension sources", () => {
    expect(shouldReport({ message: "boom", source: "chrome-extension://abc/x.js" }, empty())).toBe(false);
    expect(shouldReport({ message: "boom", source: "moz-extension://abc/x.js" }, empty())).toBe(false);
    expect(shouldReport({ message: "boom", stack: "at f (chrome-extension://abc/x.js:1:1)" }, empty())).toBe(false);
  });
});

describe("trimReport", () => {
  it("trims every string to the rule limits", () => {
    const long = "a".repeat(5000);
    const r = trimReport({ message: long, stack: long, page: long, source: long, userAgent: long, role: long, appVersion: long });
    expect(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.length]))).toEqual({
      message: 500, stack: 2000, page: 300, source: 300, userAgent: 300, role: 50, appVersion: 50,
    });
  });
  it("omits absent fields, stringifies appVersion, keeps integer line/col only", () => {
    expect(trimReport({ message: "m", stack: undefined, source: "", role: null, appVersion: 9, line: 3, col: 1.5 }))
      .toEqual({ message: "m", appVersion: "9", line: 3 });
  });
  it("drops query strings and hashes from URLs (sign-in links, join codes)", () => {
    const r = trimReport({
      message: "m",
      source: "https://a/index.html?oobCode=SECRET#x",
      stack: "at f (https://a/index.html?oobCode=SECRET:4:2)",
    });
    expect(r.source).toBe("https://a/index.html");
    expect(r.stack).toBe("at f (https://a/index.html:4:2)");
  });
});

describe("trimReport URL scrub with an unencoded ':' in the query", () => {
  const url = "https://a/index.html?continueUrl=https://b/x&oobCode=SECRET";
  it("cuts source from the first ? or #", () => {
    expect(trimReport({ message: "m", source: url }).source).toBe("https://a/index.html");
    expect(trimReport({ message: "m", source: "https://a/p#t=1:SECRET" }).source).toBe("https://a/p");
  });
  it("strips the whole query/hash in stack, keeping only a trailing :line:col", () => {
    const stack = `Error: m\n    at f (${url}:4:2)\n    at ${url}:10:7\ng@https://a/p#k=x:SECRET:3:1`;
    expect(trimReport({ message: "m", stack }).stack).toBe(
      "Error: m\n    at f (https://a/index.html:4:2)\n    at https://a/index.html:10:7\ng@https://a/p:3:1",
    );
    expect(trimReport({ message: "m", stack: `at ${url}` }).stack).toBe("at https://a/index.html");
  });
});

describe("createReporter", () => {
  it("sends the report with the user's uid and email", async () => {
    const { send, report } = make();
    await report({ message: "boom" });
    expect(send).toHaveBeenCalledWith({ message: "boom", uid: "u1", email: USER.email });
  });
  it("sends at most 5 per page load", async () => {
    const { send, report } = make();
    for (let i = 0; i < 8; i++) await report({ message: "e" + i });
    expect(send).toHaveBeenCalledTimes(5);
  });
  it("does not repeat the same message+source in a tab, even after a reload", async () => {
    const storage = fakeStorage();
    const a = make({ storage });
    await a.report({ message: "boom", source: "s.js" });
    await a.report({ message: "boom", source: "s.js" });
    const b = make({ storage });
    await b.report({ message: "boom", source: "s.js" });
    await b.report({ message: "boom", source: "other.js" });
    expect(a.send).toHaveBeenCalledTimes(1);
    expect(b.send).toHaveBeenCalledTimes(1);
  });
  it("writes nothing when signed out", async () => {
    const { send, report } = make({ getUser: async () => null });
    await report({ message: "boom" });
    expect(send).not.toHaveBeenCalled();
  });
  it("never throws: failed writes and broken storage are swallowed", async () => {
    const broken = { getItem() { throw new Error("no"); }, setItem() { throw new Error("no"); } };
    const send = vi.fn(async () => { throw new Error("denied"); });
    const { report } = make({ send, storage: broken });
    await expect(report({ message: "boom" })).resolves.toBeUndefined();
    expect(send).toHaveBeenCalled();
    await expect(make({ getUser: async () => { throw new Error("x"); } }).report({ message: "b" })).resolves.toBeUndefined();
  });
});

describe("failed dashboard loads", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const KEY = "lms.loadErrors";
  const err = (code = "resource-exhausted", message = "Quota exceeded.") => Object.assign(new Error(message), { code });
  const page = { page: "student", role: "student" };
  const queued = (s) => JSON.parse(s.getItem(KEY) || "[]");
  const setup = (over = {}) => {
    const queueStorage = over.queueStorage || fakeStorage();
    const m = make({ queueStorage, ...over });
    return { ...m, send: over.send || m.send, queueStorage };
  };
  const offline = () => setup({ online: () => false });

  it("sends a prefixed message with the Firestore code, and leaves nothing queued", async () => {
    const { send, report, queueStorage } = setup();
    await report.loadFailed(err(), page);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0][0];
    expect(sent).toMatchObject({ message: "Dashboard load failed [resource-exhausted]: Quota exceeded.", uid: "u1", email: USER.email, ...page });
    expect(queued(queueStorage)).toEqual([]);
  });
  it("labels errors without a code, and keeps the rule limits and URL scrub", async () => {
    const { send, report } = setup();
    const slow = new Error("Taking too long " + "x".repeat(900));
    slow.stack = "at f (https://a/x.js?oobCode=SECRET:1:2)";
    await report.loadFailed(slow, page);
    const sent = send.mock.calls[0][0];
    expect(sent.message.startsWith("Dashboard load failed [timeout]: ")).toBe(true);
    expect(sent.message).toHaveLength(500);
    expect(sent.stack).toBe("at f (https://a/x.js:1:2)");
  });
  it("keeps the report while offline, with the uid but no email", async () => {
    const { send, report, queueStorage } = offline();
    await report.loadFailed(err("unavailable", "Offline for someone@test.com"), page);
    expect(send).not.toHaveBeenCalled();
    expect(queued(queueStorage)).toHaveLength(1);
    expect(queued(queueStorage)[0].uid).toBe("u1");
    expect(queueStorage.getItem(KEY)).not.toContain("@test.com");
    expect(queueStorage.getItem(KEY)).not.toContain(USER.email);
  });
  it("sends it on a later page load with the original time, then removes it", async () => {
    const first = offline();
    await first.report.loadFailed(err("unavailable", "down"), page);
    const at = Date.now();
    const later = setup({ queueStorage: first.queueStorage, now: () => at + DAY });
    await later.report.flush();
    const { message } = later.send.mock.calls[0][0];
    expect(message.startsWith("Dashboard load failed [unavailable] (happened ")).toBe(true);
    expect(message).toContain("sent late): down");
    expect(queued(first.queueStorage)).toEqual([]);
    await later.report.flush();
    expect(later.send).toHaveBeenCalledTimes(1);
  });
  it("never sends another user's entry", async () => {
    const first = offline();
    await first.report.loadFailed(err(), page);
    const other = setup({ queueStorage: first.queueStorage, getUser: async () => ({ uid: "u2", email: "other@test.com" }) });
    await other.report.flush();
    expect(other.send).not.toHaveBeenCalled();
    expect(queued(first.queueStorage)).toHaveLength(1);
    const out = setup({ queueStorage: first.queueStorage, getUser: async () => null });
    await out.report.flush();
    expect(out.send).not.toHaveBeenCalled();
  });
  it("drops entries older than 7 days and keeps at most 5", async () => {
    let time = 1000;
    const a = setup({ online: () => false, now: () => time });
    for (let i = 0; i < 8; i++) await a.report.loadFailed(err("internal", "e" + i), page);
    expect(queued(a.queueStorage).map((e) => e.report.message.slice(-2))).toEqual(["e3", "e4", "e5", "e6", "e7"]);
    time += 8 * DAY;
    const b = setup({ queueStorage: a.queueStorage, now: () => time });
    await b.report.flush();
    expect(b.send).not.toHaveBeenCalled();
    expect(queued(a.queueStorage)).toEqual([]);
  });
  it("keeps the entry when the send fails", async () => {
    const send = vi.fn(async () => { throw new Error("denied"); });
    const { report, queueStorage } = setup({ send });
    await expect(report.loadFailed(err(), page)).resolves.toBeUndefined();
    expect(queued(queueStorage)).toHaveLength(1);
  });
  it("does not send twice while a write is still pending (offline addDoc never resolves)", async () => {
    let done;
    const send = vi.fn(() => new Promise((r) => { done = r; }));
    const { report, queueStorage } = setup({ send });
    report.loadFailed(err(), page);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    report.loadFailed(err(), page);
    report.flush();
    await new Promise((r) => setTimeout(r, 10));
    expect(send).toHaveBeenCalledTimes(1);
    expect(queued(queueStorage)).toHaveLength(1);
    done();
    await vi.waitFor(() => expect(queued(queueStorage)).toEqual([]));
  });
  it("a retry loop records it once", async () => {
    const { send, report, queueStorage } = setup();
    for (let i = 0; i < 10; i++) await report.loadFailed(err(), page);
    expect(send).toHaveBeenCalledTimes(1);
    expect(queued(queueStorage)).toEqual([]);
  });
  it("shares the 5-per-page cap, also when sends keep failing", async () => {
    const send = vi.fn(async () => { throw new Error("denied"); });
    const { report } = setup({ send });
    for (let i = 0; i < 12; i++) await report.loadFailed(err(), page);
    expect(send).toHaveBeenCalledTimes(5);
  });
  it("still sends, and never throws, when storage is blocked", async () => {
    const broken = { getItem() { throw new Error("no"); }, setItem() { throw new Error("no"); } };
    const { send, report } = setup({ queueStorage: broken, storage: broken });
    await expect(report.loadFailed(err(), page)).resolves.toBeUndefined();
    await expect(report.loadFailed(undefined, page)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalled();
  });
});

describe("load timeouts", () => {
  it('labels "... timed out" as a timeout', async () => {
    const { send, report } = make({ queueStorage: fakeStorage() });
    await report.loadFailed(new Error("Loading sections timed out"), { page: "teacher" });
    expect(send.mock.calls[0][0].message).toBe("Dashboard load failed [timeout]: Loading sections timed out");
  });
});
