import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dedupeToolCallStream,
  stripLegacyFields
} from "../src/ai-stream-fix.ts";

// Shape of a real Llama 3.3 chunk from Workers AI: the same argument piece twice
const DOUBLED = `data: ${JSON.stringify({
  choices: [
    {
      index: 0,
      delta: { tool_calls: [{ index: 0, function: { arguments: "npm" } }] }
    }
  ],
  tool_calls: [{ arguments: "npm" }]
})}`;

const DOUBLED_TEXT = `data: ${JSON.stringify({
  choices: [{ index: 0, delta: { content: "Based" } }],
  response: "Based",
  tool_calls: []
})}`;

test("stripLegacyFields removes the duplicate top-level tool_calls", () => {
  const out = JSON.parse(stripLegacyFields(DOUBLED).slice(6));
  assert.equal("tool_calls" in out, false);
  assert.equal(out.choices[0].delta.tool_calls[0].function.arguments, "npm");
});

test("stripLegacyFields leaves other lines alone", () => {
  for (const line of [
    "data: [DONE]",
    "",
    'data: {"response":"hi","tool_calls":[]}'
  ]) {
    assert.equal(stripLegacyFields(line), line);
  }
});

test("dedupeToolCallStream handles lines split across chunks", async () => {
  const enc = new TextEncoder();
  const text = `${DOUBLED}\n\ndata: [DONE]\n\n`;
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(text.slice(0, 40)));
      c.enqueue(enc.encode(text.slice(40)));
      c.close();
    }
  });
  const out = await new Response(dedupeToolCallStream(source)).text();
  assert.equal((out.match(/"npm"/g) ?? []).length, 1);
  assert.ok(out.includes("data: [DONE]"));
});

test("stripLegacyFields removes the duplicate top-level response text", () => {
  const out = JSON.parse(stripLegacyFields(DOUBLED_TEXT).slice(6));
  assert.equal("response" in out, false);
  assert.equal(out.choices[0].delta.content, "Based");
});
