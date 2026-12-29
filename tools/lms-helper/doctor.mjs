// Says what the laptop helper still needs. Prints names and how to fix them,
// never a setting's value, and never opens a key file.
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findClaude } from "./claude.mjs";

const inside = (path, root) => {
  const p = resolve(path).toLowerCase();
  const r = resolve(root).toLowerCase();
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
};

export function checkSetup({ env, fileExists, isFolder, canWrite, findProgram, hasModule, repoRoots, nodeVersion }) {
  const results = [];
  const add = (name, problem, fix, required = true) => results.push({
    name, required, ok: !problem, status: !problem ? "OK" : problem, message: problem ? fix : "",
  });
  const outside = (p) => !repoRoots.some((root) => inside(p, root));

  const email = env.LMS_OWNER_EMAIL;
  add("LMS_OWNER_EMAIL", !email ? "MISSING" : /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? "" : "WRONG",
    "Set it to the address you sign in to the LMS with.");

  const key = env.LMS_ADMIN_KEY;
  add("LMS_ADMIN_KEY", !key ? "MISSING" : fileExists(key) && outside(key) ? "" : "WRONG",
    "Set it to the path of the service account file. Keep that file outside the project folder.");

  const folders = ["LMS_HELPER_DIR", "LMS_PRIVATE_DIR"];
  const shared = env.LMS_HELPER_DIR && env.LMS_PRIVATE_DIR
    && (inside(env.LMS_HELPER_DIR, env.LMS_PRIVATE_DIR) || inside(env.LMS_PRIVATE_DIR, env.LMS_HELPER_DIR));
  for (const name of folders) {
    const dir = env[name];
    add(name, !dir ? "MISSING" : isFolder(dir) && canWrite(dir) && outside(dir) && !shared ? "" : "WRONG",
      "Make a folder you can write to, outside the project, separate from the other one, and set this to its path.");
  }

  const [major, minor] = String(nodeVersion).split(".").map(Number);
  add("Node", major > 20 || (major === 20 && minor >= 12) ? "" : "WRONG", "Install Node 20.12 or newer.");
  add("firebase-admin", hasModule("firebase-admin") ? "" : "MISSING", "Run npm ci in the project folder.");
  add("claude", findProgram("claude") ? "" : "MISSING", "Install Claude Code and sign in once.");

  // For later runs (making modules); the helper starts without them.
  add("LMS_MODULE_APP", env.LMS_MODULE_APP && isFolder(env.LMS_MODULE_APP) ? "" : "MISSING",
    "Needed by Create: the ModuleGenerator app folder.", false);
  add("helper-settings.json", env.LMS_PRIVATE_DIR && fileExists(resolve(env.LMS_PRIVATE_DIR, "helper-settings.json")) ? "" : "MISSING",
    "Needed by Create: copy tools/lms-helper/helper-settings.example.json into LMS_PRIVATE_DIR and fill it in.", false);
  add("rclone", findProgram("rclone") ? "" : "MISSING", "Needed later, to upload files to Drive.", false);
  add("RCLONE_CONFIG", env.RCLONE_CONFIG ? "" : "MISSING", "Needed later, with rclone.", false);
  return results;
}

// This worktree and the main checkout: nothing private may sit in either.
function projectRoots() {
  const here = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  try {
    const git = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: here, encoding: "utf8" }).trim();
    return [here, dirname(resolve(here, git))];
  } catch {
    return [here];
  }
}

function onPath(name) {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const path = process.env.PATH || process.env.Path || "";
  return path.split(process.platform === "win32" ? ";" : ":").some((dir) => dir && existsSync(resolve(dir, exe)));
}

export function checkThisComputer(env = process.env) {
  const here = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  return checkSetup({
    env,
    repoRoots: projectRoots(),
    nodeVersion: process.versions.node,
    fileExists: (p) => existsSync(p) && statSync(p).isFile(),
    isFolder: (p) => existsSync(p) && statSync(p).isDirectory(),
    canWrite: (p) => { try { accessSync(p, constants.W_OK); return true; } catch { return false; } },
    findProgram: (name) => (name === "claude" ? !!findClaude(env) : onPath(name)),
    hasModule: (name) => existsSync(resolve(here, "node_modules", name)),
  });
}

export const report = (results) => results
  .map((r) => `${r.status.padEnd(8)}${r.name}${r.ok ? "" : ` - ${r.message}${r.required ? "" : " (not needed yet)"}`}`)
  .join("\n");

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = checkThisComputer();
  console.log(report(results));
  process.exit(results.some((r) => r.required && !r.ok) ? 1 : 0);
}
