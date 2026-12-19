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
