# Design decisions

Short records of the main choices, why they were made, and what they cost. Each one is written so that a later change can be judged against the original reasons.

Status values: **Accepted** (in the code today), **Planned** (agreed, not built yet).

---

## D1. Build a CI failure triage agent

**Status:** Accepted

**Context.** The assignment asks for an AI application on Cloudflare with an LLM, coordination, chat input and memory. The goal was a problem that engineers meet every week, where memory adds real value, and that can be shown in a two-minute demo.

**Decision.** Build an agent that diagnoses failed CI builds from pasted logs and remembers confirmed fixes.

**Why.**

- Red builds are a daily cost on every engineering team, and most of the time goes into finding the one useful line and asking whether anyone has seen it before.
- The same failures repeat (dependency drift, flaky tests, runner out of memory), so memory makes the tool better with use.
- The problem fits each required component naturally rather than forcing them in.

**Cost.** Diagnosis quality depends on the log. A truncated log or a failure whose cause is outside the log can only get a low-confidence answer.

---

## D2. Llama 3.3 70B on Workers AI

**Status:** Accepted

**Decision.** Use `@cf/meta/llama-3.3-70b-instruct-fp8-fast` through the `AI` binding and `workers-ai-provider`.

**Why.**

- It is the model the assignment recommends, and it supports tool calling.
- It runs on Cloudflare's network with no API key to manage.
- The `fp8-fast` variant keeps response times reasonable for a chat UI.

**Cost.** It is less reliable at multi-step tool use than the largest hosted models, which is one reason the log parsing is done in code (D3) and the triage steps will move to a Workflow (D8). Workers AI has no local simulator, so local development needs a Cloudflare login.

---

## D3. Parse logs in code, reason with the LLM

**Status:** Accepted

**Decision.** Extract the headline, key lines, failing tests, exit code and category hints with regular expressions in `src/triage.ts`. Give the results to the model as a tool output.

**Why.**

- Finding an error line is a pattern problem. Code does it quickly, at no cost, and the same way every time.
- It can be unit tested. The tests have already caught two real bugs (error class names not detected, and the user's question chosen as the headline).
- The model gets clean signals and spends its effort on explaining the cause and the fix.

**Cost.** Regular expressions miss formats they were not written for. The fallback is that the model still sees the log itself, so a missed pattern lowers quality but does not break triage.

---

## D4. Durable Object SQLite for memory

**Status:** Accepted

**Decision.** Store chat history and the `incidents` table in the agent's own Durable Object SQLite database.

**Why.**

- It comes with the Agents SDK. No extra service, binding or migration tool is needed.
- Reads and writes are local to the object and strongly consistent.
- Plain SQL makes stats such as "failures by category" a single query.

**Cost.** One Durable Object per session means memory is per session. A team needs shared memory, which means one shared object per team or a move to D1 (see ROADMAP.md). Similarity search scans rows in code, which is fine for hundreds of incidents but not for hundreds of thousands (D9).

---

## D5. A person approves every write to memory

**Status:** Accepted

**Decision.** `saveIncident` uses `needsApproval: true`. The UI shows the exact values with Approve and Reject buttons.

**Why.** Memory is only useful if it is trusted. One wrong diagnosis saved as "confirmed" would be returned as a known fix for every similar failure afterwards. A one-click review is cheap compared with that.

**Cost.** One extra click per incident. Engineers who do not click do not add to memory, so memory grows more slowly.

---

## D6. Fix the duplicated Workers AI stream in a binding wrapper

**Status:** Accepted

**Context.** In the first live test, every tool call failed and the reply text was doubled ("BasedBased on on"). Reading the raw stream from the Workers AI REST API showed that each chunk carries every piece twice: in the OpenAI-style `choices[0].delta` (`content`, `tool_calls`) and in legacy top-level fields (`response`, `tool_calls`). `workers-ai-provider` 3.3.1 reads both and appends both. Version 4.0.1 has the same code and also needs the next major version of the `ai` package.

**Decision.** Wrap the `AI` binding (`withToolCallFix` in `src/ai-stream-fix.ts`). For streamed responses, parse each `data:` line and, when an OpenAI-style delta is present, delete the legacy `response` and `tool_calls` fields.

**Why.**

- It fixes the problem at its source without forking the library.
- It is small, has unit tests built from the real chunk shape, and is safe: lines that are not JSON, `[DONE]`, and chunks with only legacy fields pass through unchanged.
- It is easy to delete once the library is fixed.

**Cost.** One more JSON parse per streamed chunk, which is small next to model latency. The wrapper depends on the stream format, so it must be re-checked when Workers AI or the provider changes. This should be reported upstream.

---

## D7. Compact long logs before they reach the model

**Status:** Accepted

**Decision.** Messages over 150 lines or 12,000 characters are reduced to the head, the tail and each error line with context, only in what the model sees.

**Why.** CI logs are often thousands of lines of setup noise. Sending all of it costs tokens, adds latency and can overflow the context window. The useful parts are almost always the error lines and the end of the log.

**Cost.** A cause that appears far from any error line, such as a warning early in the build, can be dropped. The full log is still stored and still used by `extractFailureSignature`.

---

## D8. Move the triage steps into a Cloudflare Workflow

**Status:** Planned

**Decision.** Run the triage as a `TriageWorkflow` (Agents SDK `AgentWorkflow`) with one durable step each for: extract signature, search memory, diagnose, wait for approval (`waitForApproval`), save.

**Why.**

- Today the order of steps depends on the model following the prompt. A Workflow makes the order explicit and guaranteed.
- Each step is retried on its own if it fails, and the run survives restarts.
- Waiting for approval can last hours or days without holding a connection open.
- Progress can be streamed to the chat with `reportProgress`.

**Cost.** More moving parts and a second binding to configure. The chat agent becomes a coordinator that starts the Workflow and relays its progress.

---

## D9. Vectorize for semantic matching

**Status:** Planned

**Decision.** Embed each incident headline with `@cf/baai/bge-base-en-v1.5` and store it in a Vectorize index. Search by vector similarity, and keep SQLite as the source of truth for the incident details.

**Why.** Word overlap misses the same failure described with different words, for example `Cannot find module 'x'` versus `ModuleNotFoundError: No module named 'x'`. Embeddings match on meaning and scale to large histories.

**Cost.** An extra binding and an index to create, an embedding call on every save and search, and two stores that must be kept in step.
