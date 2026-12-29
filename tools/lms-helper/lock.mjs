// One helper at a time. The lock file is replaced only when its owner is gone
// or has stopped refreshing it.
import { closeSync, openSync, readFileSync, rmSync, statSync, utimesSync, writeSync } from "node:fs";
import { join } from "node:path";

const STALE_MS = 10 * 60000;

function running(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

// Returns a function that releases the lock, or null when another helper has it.
export function takeLock(dir, { pid = process.pid, isAlive = running, now = Date.now } = {}) {
  const file = join(dir, "helper.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = openSync(file, "wx");
      writeSync(handle, JSON.stringify({ pid, startedAt: now() }));
      closeSync(handle);
      const beat = setInterval(() => { try { utimesSync(file, new Date(), new Date()); } catch { /* released */ } }, 60000);
      beat.unref();
      return () => { clearInterval(beat); rmSync(file, { force: true }); };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let holder = null;
      try { holder = JSON.parse(readFileSync(file, "utf8")).pid; } catch { /* half written */ }
      const stale = now() - statSync(file).mtimeMs > STALE_MS || (holder !== null && !isAlive(holder));
      if (!stale) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}
