import { describe, it, expect } from "vitest";
import { createServer } from "node:net";
import { portInUse, isOwnEmulator } from "../../tools/lms-agent/run-agent-tests.mjs";

describe("agent test runner", () => {
  it("sees a port that is taken", async () => {
    const server = createServer();
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address();
    expect(await portInUse(port)).toBe(true);
    await new Promise((done) => server.close(done));
    expect(await portInUse(port)).toBe(false);
  });
  it("only claims the emulator of its own project started after it", () => {
    const cmd = "java -jar cloud-firestore-emulator-v1.jar --port 8080 --project_id demo-lms-agent";
    expect(isOwnEmulator({ cmd, started: 200 }, 100)).toBe(true);
    expect(isOwnEmulator({ cmd, started: 50 }, 100)).toBe(false);
    expect(isOwnEmulator({ cmd: cmd.replace("demo-lms-agent", "demo-lms-rules"), started: 200 }, 100)).toBe(false);
    expect(isOwnEmulator({ cmd: "java -jar other.jar demo-lms-agent", started: 200 }, 100)).toBe(false);
  });
});
