import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compactLog,
  extractSignature,
  KEYWORD_MIN_SCORE,
  looksLikeLog,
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

test("looksLikeLog accepts short logs pasted as one line", () => {
  // Inputs from live testing that the chat model treated as questions
  for (const text of [
    "Error: Cannot find module 'left-pad' required by build.js, exit code 1",
    "FATAL: test suite timed out after 600s in job integration-tests, exit code 124",
    "error[E0425]: cannot find value `config` in this scope",
    "npm ERR! code ERESOLVE",
    "panic: runtime error: invalid memory address or nil pointer dereference"
  ]) {
    assert.equal(looksLikeLog(text), true, text);
  }
});

test("looksLikeLog accepts multi-line logs with a CI error marker", () => {
  assert.equal(
    looksLikeLog(
      "Run make build\nKilled\n##[error]Process completed with exit code 137."
    ),
    true
  );
  assert.equal(
    looksLikeLog("[INFO] Building app\n[ERROR] Failed to execute goal"),
    true
  );
});

test("looksLikeLog rejects questions and plain sentences", () => {
  for (const text of [
    "How sure are you that this is memory and not a code bug?",
    "Why did this build fail?",
    "What breaks our builds most often?",
    "the build failed again this morning",
    "thanks, that fixed it"
  ]) {
    assert.equal(looksLikeLog(text), false, text);
  }
});

test("keyword cutoff keeps real matches and drops unrelated ones", () => {
  const score = (a: string, b: string) =>
    similarity(normalize(a), normalize(b));
  // Same failure, different wording or run
  assert.ok(
    score(
      "npm ERR! code ERESOLVE",
      "npm ERR! code ERESOLVE npm ERR! ERESOLVE unable to resolve dependency tree"
    ) >= KEYWORD_MIN_SCORE
  );
  // Unrelated failures that share only "Error:" and "exit code" (live test, scored 0.23)
  assert.ok(
    score(
      "Error: Cannot find module 'left-pad' required by build.js, exit code 1",
      "Error: Process completed with exit code 137."
    ) < KEYWORD_MIN_SCORE
  );
});
