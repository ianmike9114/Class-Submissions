// Runs Claude locked down: no tools, no MCP, no browser, no saved session, an
// environment without keys, and the prompt on stdin. It answers in JSON only.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const KEEP_ENV = ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA", "CLAUDE_CONFIG_DIR"];
const MAX_OUTPUT = 2 * 1024 * 1024;

// Only "Check all" may read, and only the files in its own run folder.
export const claudeArgs = (schema, tools = "") => [
  "-p", "--restricted", "--tools", tools, "--strict-mcp-config", "--disallowedTools", "mcp__*", "--no-chrome",
  "--permission-mode", "dontAsk", "--no-session-persistence", "--model", "sonnet",
  "--output-format", "json", "--json-schema", JSON.stringify(schema),
];

export function claudeEnv(env = process.env) {
  const wanted = new Set(KEEP_ENV.map((k) => k.toUpperCase()));
  return Object.fromEntries(Object.entries(env).filter(([k]) => wanted.has(k.toUpperCase())));
}

// The real program, not the npm shim: a shim would mangle the empty --tools
// value and the JSON schema.
export function findClaude(env = process.env, exists = existsSync) {
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  const path = env.PATH || env.Path || "";
  for (const dir of path.split(process.platform === "win32" ? ";" : ":").filter(Boolean)) {
    for (const found of [join(dir, exe), join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", exe)]) {
      if (exists(found)) return found;
    }
  }
  return null;
}

function parse(stdout) {
  const out = JSON.parse(stdout);
  if (out.structured_output) return out.structured_output;
  return JSON.parse(out.result);
}

// {ok: true, data} or {ok: false, kind: "limit" | "timeout" | "bad" | "failed"}.
export function runClaude({ prompt, schema, cwd, tools = "", timeoutMs = 300000, spawnImpl = spawn, program = findClaude(), env = process.env }) {
  return new Promise((resolve) => {
    if (!program) return resolve({ ok: false, kind: "failed" });
    let child;
    try {
      child = spawnImpl(program, claudeArgs(schema, tools), { cwd, env: claudeEnv(env), shell: false, windowsHide: true });
    } catch {
      return resolve({ ok: false, kind: "failed" });
    }
    let out = "";
    let err = "";
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const stop = (kind) => { child.kill(); finish({ ok: false, kind }); };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    child.stdout.setEncoding("utf8"); // a letter may arrive split in two
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; if (out.length > MAX_OUTPUT) stop("bad"); });
    child.stderr.on("data", (d) => { if (err.length < 10000) err += d; });
    child.on("error", () => finish({ ok: false, kind: "failed" }));
    child.on("close", (code) => {
      let reply = null;
      try { reply = JSON.parse(out); } catch { /* not JSON */ }
      const failed = code !== 0 || reply?.is_error;
      if (failed) {
        const said = `${err} ${reply?.result ?? ""}`;
        return finish({ ok: false, kind: /usage limit|rate limit|limit (reached|will reset)|hit your limit/i.test(said) ? "limit" : "failed" });
      }
      try {
        finish({ ok: true, data: parse(out) });
      } catch {
        finish({ ok: false, kind: "bad" });
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
}
