import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  readProjectId, buildChecks, classifySite, classifyFirestore, runCheck, runChecks,
  decideAlert, alertIssues, testAlert, ALERT_TITLE,
} from "../../scripts/uptime-check.mjs";

const res = (status, body = "") => ({ status, text: async () => body });
const denied = JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED" } });
const fast = { sleep: async () => {} };
const site = { id: "lms", name: "LMS site", url: "https://x", expect: "Class Submissions" };
const BOT = { login: "github-actions[bot]" };

describe("checks", () => {
  it("reads the project id from js/firebase-config.js", () => {
    const id = readProjectId(readFileSync("js/firebase-config.js", "utf8"));
    expect(id).toMatch(/^[a-z0-9-]+$/);
    const db = buildChecks(id).find((c) => c.firestore);
    expect(db.url).toBe(`https://firestore.googleapis.com/v1/projects/${id}/databases/(default)/documents/subjects/healthcheck`);
    expect(() => readProjectId("nothing here")).toThrow();
  });
  it("covers the three sites and the database", () => {
    expect(buildChecks("p").map((c) => c.id)).toEqual(["lms", "tracer", "attendance", "database"]);
  });
  it("a site needs HTTP 200 and its own words", () => {
    expect(classifySite(200, "<title>Class Submissions</title>", "Class Submissions").ok).toBe(true);
    expect(classifySite(200, "Deployment not found", "Class Submissions")).toMatchObject({ ok: false });
    expect(classifySite(503, "Class Submissions", "Class Submissions").detail).toContain("503");
  });
  it("database: a refused signed-out read is healthy", () => {
    expect(classifyFirestore(403, denied).ok).toBe(true);
  });
  it("database: 429 or RESOURCE_EXHAUSTED is the free limit", () => {
    for (const r of [classifyFirestore(429, ""), classifyFirestore(403, '{"error":{"status":"RESOURCE_EXHAUSTED"}}')]) {
      expect(r).toEqual({ ok: false, detail: "daily free limit reached or too many requests" });
    }
  });
  it("database: an answered signed-out read is unexpected, worded neutrally (issues are public)", () => {
    for (const status of [200, 404]) {
      expect(classifyFirestore(status, "{}")).toEqual({ ok: false, detail: `unexpected answer (HTTP ${status}), see the monitoring notes` });
    }
  });
  it("database: anything else is not answering", () => {
    for (const [status, body] of [[500, ""], [503, "<html>"], [403, "<html>blocked</html>"], [400, "{}"]]) {
      expect(classifyFirestore(status, body).detail).toContain("not answering");
    }
  });
});

describe("retry and timeout", () => {
  it("counts a check as failed only after 3 attempts, 20 s apart", async () => {
    const fetch = vi.fn(async () => res(500));
    const sleep = vi.fn(async () => {});
    const r = await runCheck(site, { fetch, sleep });
    expect(r).toMatchObject({ id: "lms", ok: false });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[20000], [20000]]);
  });
  it("passes when a retry succeeds", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(res(502)).mockResolvedValue(res(200, "Class Submissions"));
    expect((await runCheck(site, { fetch, ...fast })).ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("aborts a request that hangs", async () => {
    const fetch = (url, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const r = await runCheck(site, { fetch, timeout: 5, ...fast });
    expect(r).toMatchObject({ ok: false, detail: "no answer (timed out)" });
  });
  it("reports a network error, and database errors as not answering", async () => {
    const fetch = async () => { throw new TypeError("fetch failed"); };
    const [a, b] = await runChecks([site, buildChecks("p")[3]], { fetch, ...fast });
    expect(a.detail).toBe("could not connect");
    expect(b.detail).toBe("not answering (could not connect)");
  });
});

const fail = (...ids) => ["lms", "database"].map((id) => ({ id, name: id, ok: !ids.includes(id), detail: "broken" }));
const issue = (over = {}) => ({ number: 7, title: ALERT_TITLE, user: BOT, body: "x\n<!-- failing: lms -->", ...over });

describe("decideAlert", () => {
  it("opens when something fails and no alert is open", () => {
    expect(decideAlert(fail("lms"), [])).toEqual({ action: "open", failing: ["lms"] });
  });
  it("does nothing when all is well and nothing is open", () => {
    expect(decideAlert(fail(), []).action).toBe("none");
  });
  it("stays quiet while the same checks keep failing", () => {
    expect(decideAlert(fail("lms"), [issue()]).action).toBe("none");
  });
  it("comments when the set of failing checks changes", () => {
    expect(decideAlert(fail("lms", "database"), [issue()])).toMatchObject({ action: "comment", number: 7 });
    expect(decideAlert(fail("database"), [issue()]).action).toBe("comment");
  });
  it("closes when everything passes", () => {
    expect(decideAlert(fail(), [issue()])).toEqual({ action: "close", number: 7, failing: [] });
  });
  it("ignores issues from other authors, other titles and pull requests", () => {
    const others = [issue({ user: { login: "stranger" } }), issue({ title: "Something else" }), issue({ pull_request: {} })];
    expect(decideAlert(fail("lms"), others).action).toBe("open");
    expect(decideAlert(fail(), others).action).toBe("none");
  });
});

describe("GitHub alerting", () => {
  const ctx = (issues) => {
    const calls = [];
    const gh = vi.fn((method, path, body) => {
      calls.push({ method, path, body });
      if (method === "GET") return issues;
      return { number: 99 };
    });
    return { calls, opts: { gh, repo: "o/r", owner: "o", runUrl: "https://run", now: new Date("2026-12-29T00:00:00Z") } };
  };
  const writes = (calls) => calls.filter((c) => c.method !== "GET");

  it("opens one issue that assigns and mentions the owner, in Manila time", async () => {
    const { calls, opts } = ctx([]);
    await alertIssues(fail("database"), opts);
    const [open] = writes(calls);
    expect(open).toMatchObject({ method: "POST", path: "repos/o/r/issues", body: { title: ALERT_TITLE, assignees: ["o"] } });
    for (const text of ["@o", "database: broken", "8:00", "https://run", "Vercel", "Usage", "<!-- failing: database -->"]) {
      expect(open.body.body).toContain(text);
    }
    expect(calls[0].path).toContain("creator=github-actions%5Bbot%5D");
  });
  it("comments once on a change and remembers the new set", async () => {
    const { calls, opts } = ctx([issue()]);
    await alertIssues(fail("lms", "database"), opts);
    const [comment, patch] = writes(calls);
    expect(comment.path).toBe("repos/o/r/issues/7/comments");
    expect(patch).toMatchObject({ method: "PATCH", path: "repos/o/r/issues/7" });
    expect(decideAlert(fail("lms", "database"), [issue({ body: patch.body.body })]).action).toBe("none");
  });
  it("comments recovered and closes", async () => {
    const { calls, opts } = ctx([issue()]);
    await alertIssues(fail(), opts);
    const [comment, close] = writes(calls);
    expect(comment.path).toBe("repos/o/r/issues/7/comments");
    expect(comment.body.body.toLowerCase()).toContain("recovered");
    expect(close).toMatchObject({ method: "PATCH", path: "repos/o/r/issues/7", body: { state: "closed" } });
  });
  it("writes nothing when nothing changed", async () => {
    const { calls, opts } = ctx([issue()]);
    await alertIssues(fail("lms"), opts);
    expect(writes(calls)).toEqual([]);
  });
  it("lets a GitHub failure fail the job", async () => {
    const gh = () => { throw new Error("gh broke"); };
    await expect(alertIssues(fail("lms"), { ...ctx([]).opts, gh })).rejects.toThrow("gh broke");
  });
  it("test alert opens a TEST issue and closes it, under another title", async () => {
    const { calls, opts } = ctx([]);
    await testAlert(opts);
    const [open, close] = writes(calls);
    expect(open.body.title).toContain("TEST");
    expect(open.body.title).not.toBe(ALERT_TITLE);
    expect(close).toMatchObject({ method: "PATCH", path: "repos/o/r/issues/99", body: { state: "closed" } });
  });
});
