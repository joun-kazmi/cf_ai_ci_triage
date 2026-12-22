import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowed, limitKey } from "../src/limits";

/** Fake of the Rate Limiting binding: allows `max` calls per key */
function fakeLimiter(max: number) {
  const counts = new Map<string, number>();
  return {
    keys: counts,
    async limit({ key }: { key: string }) {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= max };
    }
  };
}

test("limitKey combines the visitor and the action", () => {
  assert.equal(limitKey("203.0.113.7", "triage"), "203.0.113.7:triage");
  assert.equal(limitKey(undefined, "chat"), "unknown:chat");
  assert.equal(limitKey("  ", "approve"), "unknown:approve");
});

test("isAllowed blocks a visitor after the limit, per action", async () => {
  const limiter = fakeLimiter(2);
  assert.equal(await isAllowed(limiter, "1.1.1.1", "triage"), true);
  assert.equal(await isAllowed(limiter, "1.1.1.1", "triage"), true);
  assert.equal(await isAllowed(limiter, "1.1.1.1", "triage"), false);
  // Approvals and other visitors are counted separately
  assert.equal(await isAllowed(limiter, "1.1.1.1", "approve"), true);
  assert.equal(await isAllowed(limiter, "2.2.2.2", "triage"), true);
});

test("isAllowed fails open when the limiter is missing or errors", async () => {
  assert.equal(await isAllowed(undefined, "1.1.1.1", "chat"), true);
  const broken = {
    limit: async () => {
      throw new Error("limiter unavailable");
    }
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal(await isAllowed(broken, "1.1.1.1", "chat"), true);
  } finally {
    console.error = originalError;
  }
});
