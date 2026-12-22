import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compactLog,
  extractSignature,
  normalize,
  similarity
} from "../src/triage.ts";

const GITHUB_LOG = `2026-12-20T10:41:02.1180000Z ##[group]Run npm test
2026-12-20T10:41:09.4410000Z PASS src/utils.test.ts
2026-12-20T10:41:09.4420000Z FAIL src/api/users.test.ts
2026-12-20T10:41:09.4430000Z   ✕ creates a user (52 ms)
2026-12-20T10:41:09.4440000Z     AssertionError: expected 200 to equal 201
2026-12-20T10:41:09.4450000Z Tests: 1 failed, 41 passed, 42 total
2026-12-20T10:41:09.5120000Z ##[error]Process completed with exit code 1.`;

test("extractSignature finds the real failure, not the exit line", () => {
  const sig = extractSignature(GITHUB_LOG);
  assert.equal(sig.headline, "FAIL src/api/users.test.ts");
  assert.equal(sig.exitCode, 1);
  assert.deepEqual(sig.failingTests, [
    "src/api/users.test.ts",
    "creates a user"
  ]);
  assert.ok(sig.categoryHints.includes("code_regression"));
});

test("extractSignature ignores '0 failed' summary lines", () => {
  const sig = extractSignature("Tests: 0 failed, 10 passed\nall good");
  assert.equal(sig.keyLines.length, 0);
});

test("extractSignature hints infrastructure for exit code 137", () => {
  const sig = extractSignature(
    "Killed\nError: Process completed with exit code 137."
  );
  assert.equal(sig.exitCode, 137);
  assert.equal(sig.categoryHints[0], "infrastructure");
});

test("normalize makes two runs of the same failure match", () => {
  const a = normalize("Error: connect ECONNRESET 140.82.112.4:443");
  const b = normalize("Error: connect ECONNRESET 20.27.177.113:443");
  assert.equal(a, b);
  assert.equal(
    normalize("at /home/runner/work/app/app/src/server.ts:42:7"),
    "at <path>/server.ts:<n>:<n>"
  );
});

test("similarity ranks the same error above an unrelated one", () => {
  const seen = normalize("npm ERR! ERESOLVE unable to resolve dependency tree");
  const same = normalize(
    "npm ERR! code ERESOLVE unable to resolve dependency tree"
  );
  const other = normalize("No space left on device");
  assert.ok(similarity(seen, same) > 0.5);
  assert.equal(similarity(seen, other), 0);
});

test("compactLog keeps errors and drops noise in long logs", () => {
  const noise = Array.from({ length: 2000 }, (_, i) => `step ${i} ok`);
  noise[1000] = "TypeError: Cannot read properties of undefined (reading 'id')";
  const out = compactLog(noise.join("\n"));
  assert.ok(out.includes("TypeError: Cannot read properties of undefined"));
  assert.ok(out.includes("lines omitted"));
  assert.ok(out.length < 12_100);
});

test("compactLog leaves short messages unchanged", () => {
  assert.equal(compactLog("why is my build red?"), "why is my build red?");
});

test("extractSignature skips the user's question above the log", () => {
  const sig = extractSignature(
    [
      "Why did this build fail?",
      "npm ERR! code ERESOLVE",
      "npm ERR! ERESOLVE unable to resolve dependency tree",
      "##[error]Process completed with exit code 1."
    ].join("\n")
  );
  assert.equal(sig.headline, "npm ERR! code ERESOLVE");
  assert.ok(!sig.keyLines.includes("Why did this build fail?"));
});

test("extractSignature treats a bare 'Killed' line as an error line", () => {
  const sig = extractSignature(
    "webpack building\nKilled\nError: Process completed with exit code 137."
  );
  assert.ok(sig.keyLines.includes("Killed"));
  assert.equal(sig.headline, "Error: Process completed with exit code 137.");
});
