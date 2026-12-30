import { describe, it, expect, vi } from "vitest";

vi.mock("../../js/firebase-config.js", () => ({ db: {} }));
vi.mock("https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js", () => ({}));
const { helperOffline, jobText } = await import("../../js/agent-jobs.js");

const NOW = 1_900_000_000_000;

describe("laptop helper status", () => {
  it("is offline when never seen or silent for over 11 minutes", () => {
    expect(helperOffline(0, NOW)).toBe(true);
    expect(helperOffline(NOW - 11 * 60000, NOW)).toBe(false);
    expect(helperOffline(NOW - 11 * 60000 - 1, NOW)).toBe(true);
  });
});

describe("job wording", () => {
  it("says where a waiting job stands", () => {
    expect(jobText({ state: "waiting" }, false)).toBe("In line.");
    expect(jobText({ state: "waiting" }, true, "today")).toBe("Laptop offline. Last seen today.");
    expect(jobText({ state: "waiting" }, true)).toBe("Laptop offline. It has not been seen yet.");
  });
  it("does not claim work is going on while the laptop is off", () => {
    expect(jobText({ state: "working" }, true, "today")).toBe("Laptop offline. Last seen today. The job goes on when it is back.");
  });
  it("gives the reason when it needs him", () => {
    expect(jobText({ state: "needs", reason: "Claude limit reached. Try again later." }, false))
      .toBe("Needs you. Claude limit reached. Try again later.");
  });
});

describe("item job wording and checks", () => {
  it("talks about files and sending, not about splitting", () => {
    const say = (state) => jobText({ type: "makeItem", state }, false);
    expect(say("working")).toBe("Working. The laptop is making the files.");
    expect(say("ready")).toBe("Check it, then press Send.");
    expect([say("approved"), say("sending")]).toEqual(["Send is in line.", "Sending."]);
    expect(jobText({ type: "makeItem", state: "approved" }, true, "today")).toBe("Laptop offline. Last seen today.");
  });
  it("does not call a check or an undo a day split", () => {
    expect(jobText({ type: "checkAll", state: "working" }, false)).toBe("Working. The laptop is checking the work.");
    expect(jobText({ type: "checkAll", state: "sending" }, false)).toBe("Publishing.");
    expect(jobText({ type: "undoPublish", state: "working" }, false)).toBe("Working. The laptop is taking the scores back.");
  });
});
