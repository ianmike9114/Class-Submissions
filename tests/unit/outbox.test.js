import { describe, it, expect } from "vitest";
import { classifySendError, backoffMs, withSendTimeout, showOfflineBadge, tsMillis } from "../../js/outbox.js";

describe("classifySendError", () => {
  it("keeps network/server trouble for a retry", () => {
    for (const code of ["unavailable", "timeout", "deadline-exceeded", "resource-exhausted"]) {
      expect(classifySendError({ code })).toBe("retry");
    }
    expect(classifySendError(new Error("Failed to fetch"))).toBe("retry");
    expect(classifySendError(null)).toBe("retry");
  });
  it("stops on a refusal so it never loops forever", () => {
    expect(classifySendError({ code: "permission-denied" })).toBe("permanent");
    expect(classifySendError({ code: "unauthenticated" })).toBe("retry");
    expect(classifySendError({ code: "invalid-argument" })).toBe("permanent");
    expect(classifySendError(Object.assign(new Error("x"), { stateChanged: true }))).toBe("permanent");
  });
});

describe("backoffMs", () => {
  it("doubles from 15s and caps at 5 minutes", () => {
    expect(backoffMs(1)).toBe(15000);
    expect(backoffMs(2)).toBe(30000);
    expect(backoffMs(3)).toBe(60000);
    expect(backoffMs(20)).toBe(300000);
    expect(backoffMs(0)).toBe(15000);
  });
});

describe("withSendTimeout", () => {
  it("rejects with code timeout when the server never answers", async () => {
    await expect(withSendTimeout(new Promise(() => {}), 10)).rejects.toMatchObject({ code: "timeout" });
  });
  it("passes a real answer through", async () => {
    await expect(withSendTimeout(Promise.resolve("ok"), 1000)).resolves.toBe("ok");
  });
});

describe("showOfflineBadge / tsMillis", () => {
  const ts = (ms) => ({ toMillis: () => ms });
  it("shows for an offline-synced submission", () => {
    expect(showOfflineBadge({ savedOffline: true, submittedAt: 1000, syncedAt: ts(900000) })).toBe(true);
  });
  it("hides once a later online edit replaced it", () => {
    expect(showOfflineBadge({ savedOffline: true, submittedAt: 9_000_000, syncedAt: ts(1000) })).toBe(false);
  });
  it("hides without the flag or a sync time", () => {
    expect(showOfflineBadge({ submittedAt: 1, syncedAt: ts(5) })).toBe(false);
    expect(showOfflineBadge({ savedOffline: true, submittedAt: 1 })).toBe(false);
  });
  it("reads Timestamps, cached JSON copies and numbers", () => {
    expect(tsMillis(ts(42))).toBe(42);
    expect(tsMillis({ seconds: 3, nanoseconds: 0 })).toBe(3000);
    expect(tsMillis(7)).toBe(7);
    expect(tsMillis(undefined)).toBe(0);
  });
});
