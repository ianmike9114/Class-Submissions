// Runs the agent test suite on the Firestore emulator.
// On Windows `firebase emulators:exec` often leaves the emulator's java.exe alive on port 8080.
// Only the emulator this run started is stopped; if the port is already taken, nothing is run.
import { spawnSync, execFileSync } from "node:child_process";
import { connect } from "node:net";
import { isMain } from "./cli.mjs";

const PORT = 8080;
const PROJECT = "demo-lms-agent";

export function portInUse(port, host = "127.0.0.1") {
  return new Promise((done) => {
    const socket = connect({ port, host });
    socket.once("connect", () => { socket.destroy(); done(true); });
    socket.once("error", () => done(false));
  });
}

export function isOwnEmulator({ cmd, started }, since) {
  return /cloud-firestore-emulator/.test(cmd) && cmd.includes(`--project_id ${PROJECT}`) && started >= since;
}

const powershell = (script) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" }).trim();

function stopOwnEmulator(since) {
  if (process.platform !== "win32") return;
  try {
    const list = powershell("Get-CimInstance Win32_Process -Filter \"Name='java.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())`t$($_.CommandLine)\" }");
    for (const line of list.split(/\r?\n/)) {
      const [pid, started, cmd = ""] = line.split("\t");
      if (!isOwnEmulator({ cmd, started: Number(started) }, since)) continue;
      process.kill(Number(pid));
      console.log(`stopped this run's Firestore emulator (pid ${pid})`);
    }
  } catch { /* best effort */ }
}

if (isMain(import.meta.url)) {
  if (await portInUse(PORT)) {
    console.error(`Port ${PORT} is already in use, so the agent tests did not run. Close whatever is using it (netstat -ano | findstr :${PORT}) and try again.`);
    process.exit(1);
  }
  const since = Date.now();
  const r = spawnSync(
    `firebase emulators:exec --only firestore --project ${PROJECT} "vitest run --config vitest.agent.config.js"`,
    { stdio: "inherit", shell: true },
  );
  stopOwnEmulator(since);
  process.exit(r.status ?? 1);
}
