import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { signalWork, lastSignal, shouldPoll, ACTIVE_WINDOW_MS, IDLE_CHECK_MS } from "../worker/lib/wake.js";

const now = 10_000_000_000;
const idle = { now, lastActivity: now - ACTIVE_WINDOW_MS - 1, lastPoll: now - 5000, inFlight: 0, nextJobAt: null };

describe("shouldPoll", () => {
  it("leaves the database alone when nothing is happening", () => {
    expect(shouldPoll(idle)).toBe(false);
  });
  it("polls after activity, while working, when a retry is due, and hourly", () => {
    expect(shouldPoll({ ...idle, lastActivity: now - 1000 })).toBe(true);
    expect(shouldPoll({ ...idle, inFlight: 1 })).toBe(true);
    expect(shouldPoll({ ...idle, nextJobAt: now })).toBe(true);
    expect(shouldPoll({ ...idle, nextJobAt: now + 1 })).toBe(false);
    expect(shouldPoll({ ...idle, lastPoll: now - IDLE_CHECK_MS })).toBe(true);
  });
});

describe("signalWork", () => {
  it("is seen by lastSignal", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wake-")), "wake");
    expect(lastSignal(file)).toBe(0);
    signalWork(file);
    expect(lastSignal(file)).toBeGreaterThan(0);
  });
});
