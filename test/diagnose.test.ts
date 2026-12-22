import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyEdits,
  normalizeCategory,
  parseDiagnosis,
  withCategoryFallback
} from "../src/diagnose.ts";
import { embeddingText, toMemoryMatch } from "../src/memory.ts";

const VALID = {
  category: "dependency",
  confidence: "high",
  rootCause: "react-beautiful-dnd 13 needs React 18.",
  fix: "Replace it with @hello-pangea/dnd.",
  evidence: ["npm ERR! code ERESOLVE"],
  matchedIncidentId: "seed-2",
  missingInformation: null
};

test("parseDiagnosis accepts an object from JSON mode", () => {
  assert.equal(parseDiagnosis(VALID).category, "dependency");
});

test("parseDiagnosis finds JSON inside text or a code fence", () => {
  const text =
    "Here is the result:\n```json\n" + JSON.stringify(VALID) + "\n```";
  assert.equal(parseDiagnosis(text).fix, VALID.fix);
});

test("parseDiagnosis falls back for unknown category and confidence", () => {
  const d = parseDiagnosis({
    ...VALID,
    category: "cosmic_rays",
    confidence: "very"
  });
  assert.equal(d.category, "unknown");
  assert.equal(d.confidence, "low");
});

test("parseDiagnosis rejects answers with no root cause or fix", () => {
  assert.throws(() => parseDiagnosis({ category: "dependency" }));
  assert.throws(() => parseDiagnosis("no json here"));
});

test("applyEdits keeps the model's values for blank or invalid edits", () => {
  const d = parseDiagnosis(VALID);
  const edited = applyEdits(d, {
    category: "not_a_category" as never,
    rootCause: "   ",
    fix: "Pin react-beautiful-dnd and plan the migration."
  });
  assert.equal(edited.category, "dependency");
  assert.equal(edited.rootCause, VALID.rootCause);
  assert.equal(edited.fix, "Pin react-beautiful-dnd and plan the migration.");
});

test("embeddingText joins headline and key lines without duplicates", () => {
  const text = embeddingText({
    headline: "npm ERR! code ERESOLVE",
    keyLines: [
      "npm ERR! code ERESOLVE",
      "npm ERR! ERESOLVE unable to resolve dependency tree"
    ]
  });
  assert.equal(
    text,
    "npm ERR! code ERESOLVE\nnpm ERR! ERESOLVE unable to resolve dependency tree"
  );
});

test("toMemoryMatch skips vectors without a confirmed diagnosis", () => {
  assert.equal(
    toMemoryMatch({ id: "x", score: 0.9, metadata: { headline: "h" } }),
    null
  );
  const m = toMemoryMatch({
    id: "seed-2",
    score: 0.8765,
    metadata: {
      headline: "h",
      rootCause: "r",
      fix: "f",
      category: "dependency"
    }
  });
  assert.equal(m?.score, 0.88);
});

test("normalizeCategory handles the shapes Llama 3.3 returned live", () => {
  assert.equal(normalizeCategory(["dependency"]), "dependency");
  assert.equal(normalizeCategory("Dependency conflict"), "dependency");
  assert.equal(normalizeCategory("Flaky test"), "flaky_test");
  assert.equal(normalizeCategory("code-regression"), "code_regression");
  assert.equal(normalizeCategory(42), "unknown");
  assert.equal(normalizeCategory("weather"), "unknown");
});

test("parseDiagnosis accepts a category list and capitalised confidence", () => {
  const d = parseDiagnosis({
    ...VALID,
    category: ["dependency"],
    confidence: ["High"]
  });
  assert.equal(d.category, "dependency");
  assert.equal(d.confidence, "high");
});

test("withCategoryFallback uses the log pattern hint only when needed", () => {
  const unknown = parseDiagnosis({ ...VALID, category: "weather" });
  assert.equal(
    withCategoryFallback(unknown, { categoryHints: ["infrastructure"] })
      .category,
    "infrastructure"
  );
  const known = parseDiagnosis(VALID);
  assert.equal(
    withCategoryFallback(known, { categoryHints: ["infrastructure"] }).category,
    "dependency"
  );
});
