import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { checkSetup, report } from "../../tools/lms-helper/doctor.mjs";

// Made-up settings; nothing here is read from this computer.
const root = resolve("/sample/project");
const good = {
  LMS_OWNER_EMAIL: "someone@example.com",
  LMS_ADMIN_KEY: resolve("/sample/keys/account.json"),
  LMS_HELPER_DIR: resolve("/sample/helper-jobs"),
  LMS_PRIVATE_DIR: resolve("/sample/private-answers"),
  RCLONE_CONFIG: resolve("/sample/keys/rclone.conf"),
};
const run = (env = good, over = {}) => checkSetup({
  env, repoRoots: [root], nodeVersion: "22.1.0", fileExists: () => true, isFolder: () => true,
  canWrite: () => true, findProgram: () => true, hasModule: () => true, ...over,
});
const bad = (results) => results.filter((r) => r.required && !r.ok).map((r) => `${r.name}:${r.status}`);

describe("helper setup check", () => {
  it("passes when everything is set", () => expect(bad(run())).toEqual([]));
  it.each(["LMS_OWNER_EMAIL", "LMS_ADMIN_KEY", "LMS_HELPER_DIR", "LMS_PRIVATE_DIR"])("reports %s missing", (name) => {
    const { [name]: _, ...env } = good;
    expect(bad(run(env))).toEqual([`${name}:MISSING`]);
  });
  it("refuses a key or a folder inside the project", () => {
    expect(bad(run({ ...good, LMS_ADMIN_KEY: resolve(root, "account.json") }))).toEqual(["LMS_ADMIN_KEY:WRONG"]);
    expect(bad(run({ ...good, LMS_HELPER_DIR: resolve(root.toUpperCase(), "jobs") }))).toEqual(["LMS_HELPER_DIR:WRONG"]);
  });
  it("refuses one folder used for both, a bad address and an old Node", () => {
    expect(bad(run({ ...good, LMS_PRIVATE_DIR: good.LMS_HELPER_DIR }))).toHaveLength(2);
    expect(bad(run({ ...good, LMS_OWNER_EMAIL: "nope" }))).toEqual(["LMS_OWNER_EMAIL:WRONG"]);
    expect(bad(run(good, { nodeVersion: "20.11.0" }))).toEqual(["Node:WRONG"]);
    expect(bad(run(good, { findProgram: () => false, hasModule: () => false }))).toEqual(["firebase-admin:MISSING", "claude:MISSING"]);
  });
  it("only warns about what later runs need", () => {
    const results = run({ ...good, RCLONE_CONFIG: "" }, { findProgram: (n) => n === "claude" });
    expect(bad(results)).toEqual([]);
    expect(results.filter((r) => !r.ok).map((r) => r.name)).toEqual(["LMS_MODULE_APP", "rclone", "RCLONE_CONFIG"]);
  });
  it("never prints a value or a path", () => {
    const env = { ...good, LMS_OWNER_EMAIL: "bad-value-123", LMS_HELPER_DIR: resolve(root, "secretfolder") };
    const text = report(run(env, { fileExists: () => false }));
    for (const value of Object.values(env)) expect(text).not.toContain(value);
    expect(text).not.toContain("secretfolder");
  });
});
