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

**Cost.** It is less reliable at multi-step tool use than the largest hosted models, which is one reason the log parsing is done in code (D3) and the triage steps run in a Workflow (D8) rather than relying on the model to call tools in order. Workers AI has no local simulator, so local development needs a Cloudflare login.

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

**Cost.** One Durable Object per session means this store is per session. Shared memory moved to Vectorize (D9, D10). SQLite now keeps the session's incident history, used for stats and as the fallback search when Vectorize is unavailable.

---

## D5. A person approves every write to memory, and can correct it first

**Status:** Accepted

**Decision.** The workflow pauses at `waitForApproval` after the diagnosis. The triage card shows the category, root cause and fix as an editable form with **Approve and save** and **Reject**. Edits are sent as approval metadata and applied before saving. (The first version used the chat tool's `needsApproval` flag; the workflow replaced it.)

**Why.** Memory is only useful if it is trusted. One wrong diagnosis saved as "confirmed" would be returned as a known fix for every similar failure afterwards. Letting the person correct the fix, not just accept or reject it, means the saved answer is the one that actually worked.

**Cost.** One extra click per incident. Engineers who do not click do not add to memory, so memory grows more slowly. Waiting runs stay open for up to 7 days.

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

## D8. Run the triage as a Cloudflare Workflow

**Status:** Accepted

**Context.** In the first version, the chat model ran the steps itself by calling tools in the order the prompt asked. Nothing enforced that order, a failed step meant a failed chat turn, and the approval lived inside one chat turn.

**Decision.** `TriageWorkflow` (Agents SDK `AgentWorkflow`) runs five steps: extract signature, search memory, diagnose, wait for approval, save. The chat agent starts it with `runWorkflow`, receives progress through `onWorkflowProgress`, and keeps it in agent state, which the SDK syncs to the UI. At first the chat model started a run by calling a `triageLog` tool; D14 replaced that with detection in code.

**Why.**

- The order of steps is guaranteed by code, not by the model following a prompt.
- Each step is retried on its own (search 3 times, diagnose 2 times with a 2-minute timeout) without repeating finished steps.
- The wait for a person can last days and survives restarts, without holding a connection open.
- Progress per step gives the engineer something to watch instead of a spinner.

**Cost.** More moving parts: a second binding, callbacks between workflow and agent, and state to keep in step. Workflow callbacks are routed by class name, so the bundle must keep class names (checked: the production build does, and `agentBinding` is also set explicitly).

---

## D9. Vectorize for semantic matching

**Status:** Accepted

**Decision.** Embed each incident's headline plus key lines with `@cf/baai/bge-base-en-v1.5` (768 dimensions) and store it in the `ci-incidents` Vectorize index (cosine). Search returns the top 3 with a score of at least 0.8. Word-overlap search over SQLite stays as a fallback.

**Why.** Word overlap misses the same failure described with different words. Embeddings match on meaning and scale to large histories without scanning rows.

**How the threshold was chosen.** In live testing, the same `ERESOLVE` failure from two projects scored 0.87 to 0.96, the same out-of-memory failure scored 0.98, and an unrelated out-of-memory incident scored 0.72 against a dependency failure. 0.7 let that unrelated match through; 0.8 separates them. This should be re-checked against a larger evaluation set.

**Cost.** An embedding call on every search and save, an index to create once, and eventual consistency: new vectors took about two to three minutes to become searchable.

---

## D10. Private chat per browser, shared memory in vector metadata

**Status:** Accepted

**Context.** The starter template connects every browser to the same agent instance ("default"), so every visitor to a public demo would share one chat. Giving each browser its own instance fixes that, but then each instance's SQLite memory would be private too.

**Decision.** Each browser keeps a random session id in `localStorage` and connects to its own `ChatAgent`. Shared memory lives in Vectorize, with the confirmed diagnosis stored in each vector's metadata, so every session can read every incident without a shared database.

**Why.** Private chats, team-wide memory, and no extra service. Metadata is small (a few hundred bytes per incident).

**Cost.** With no sign-in, any visitor can write to shared memory, and stats (`getFailureStats`) only see the session's own history. A real rollout needs authentication, per-team indexes or namespaces, and a shared store such as D1 for stats.

---

## D11. The chat model coordinates; the diagnosis is one JSON-mode call

**Status:** Accepted

**Decision.** The chat model does not diagnose logs. It starts the workflow and answers follow-up questions from the workflow's result (`getLatestTriage`). The diagnosis itself is a single non-streaming Llama 3.3 call with `response_format: { type: "json_object" }`, temperature 0.2.

**Why.**

- A structured result can be shown as a form, edited, validated and saved. Free text cannot.
- A non-streaming call avoids the streaming tool-call problems found in D6, and a failed or unparseable answer simply fails the step so Workflows retries it.
- The chat stays short and conversational instead of repeating a long diagnosis.

**Cost.** The diagnosis appears all at once when the step finishes rather than streaming in, so the engineer watches step progress instead.

---

## D12. Parse the model's answer tolerantly

**Status:** Accepted

**Context.** In live testing, Llama 3.3 in JSON mode returned `"category": ["dependency"]`, a list instead of a string. The strict schema turned this into `unknown`.

**Decision.** `normalizeCategory` accepts a list, any capitalisation, and near-misses such as "Dependency conflict", and maps them to a known category. Confidence gets the same treatment. If the category is still unknown, the category suggested by the log patterns is used. A missing root cause or fix is still an error, so the step is retried.

**Why.** Small format slips should not lose an otherwise good diagnosis, but a diagnosis with no cause or fix is not worth showing.

**Cost.** The mapping can be wrong for an unusual phrasing. The person reviewing can correct the category before approving (D5).

---

## D13. Rate limits instead of a login for the public demo

**Status:** Accepted

**Context.** The demo is public so reviewers can try it without setup. Every chat message and triage calls Workers AI on one account, and approvals write to shared memory. Without any limit, one script could use up the daily AI allowance or fill memory with junk.

**Options considered.**

1. **A login (Cloudflare Access).** No login code is needed in the app, and approvals could record who approved them. But every reviewer would have to enter an email and a one-time code before seeing anything.
2. **Rate limits per visitor**, with Cloudflare's Rate Limiting binding.
3. **Nothing**, relying on the approval step alone.

**Decision.** Option 2. Each visitor, identified by IP address, gets 20 chat messages, 5 triage starts and 5 approvals per minute, and logs over 500,000 characters are refused. The limits are checked in `onChatMessage` before the model runs, and the agent replies with a fixed message, so a refused request costs nothing and the user always sees why. The checks live in `src/limits.ts`. They fail open: if the limiter itself errors, the request is allowed, so a limiter problem cannot break the app.

**Why.** A person triaging by hand never gets near these limits, but a script does. Reviewers can still open the URL and start immediately.

**Cost.**

- **Approximate counting.** Cloudflare counts per location and syncs in the background, so a burst can get a few extra requests through. In the live test with the limit at 1, two triages started and the third was refused.
- **Shared IPs share a limit.** People behind one office network share it.
- **No daily total.** Many visitors from different IPs can still use up the daily AI allowance. A global daily cap would need a counter in a Durable Object.
- **Not identity.** Limits do not say who approved an incident. For a real team, Cloudflare Access plus per-team memory is the next step (ROADMAP.md, item 3).

**Testing note.** The local simulator keeps counts in a small Durable Object that is shut down after about 10 idle seconds, which resets them. So a local test only shows the limit when the requests are a few seconds apart. The production check above is the reliable one.

---

## D14. Detect pasted logs in code, not with the model

**Status:** Accepted

**Context.** The chat model decided whether a message was a log by choosing to call a `triageLog` tool. In live testing it often did not for short logs: a one-line paste such as `FATAL: test suite timed out ..., exit code 124` was treated as a question. The model then called `getLatestTriage`, which returned the previous run, and described an unrelated npm failure as the cause of the timeout.

**Decision.** `looksLikeLog` in `src/triage.ts` decides. A message is a log when one of its error lines (questions excluded) is a concrete error, such as `Error:`, `npm ERR!`, `FAILED`, `panic:`, `[ERROR]` or `##[error]`, or names an exit code. A log starts the workflow straight away, with a fixed reply naming the error, and the model is not called. Everything else goes to the chat model, which no longer has a `triageLog` tool.

**Why.**

- Starting a triage is the most important action in the app, so it should not depend on the model's choice.
- `getLatestTriage` now always refers to the log the user just pasted, which removes the stale answer.
- One less model call per log, and the decision is unit tested with the exact inputs that failed.

**Cost.**

- **Plain words are not enough.** A sentence such as "the build failed again" is treated as a question, because "failed" alone is not a concrete error. A log with no error line and no exit code is not triaged.
- **Questions that include a log start a triage**, which is what the user wants in practice ("Why did this fail?" followed by the log).

---

## D15. Mask secrets in the browser, and again on the server

**Status:** Accepted

**Context.** CI logs often contain tokens, keys and connection strings. A pasted log is saved in the chat history, passed to the workflow, and sent to the model.

**Decision.** `redactSecrets` (`src/redact.ts`) replaces common secret formats with `[REDACTED]`: GitHub, AWS, Slack, npm, Google and Stripe tokens, JWTs, bearer tokens, passwords in URLs, assignments such as `DB_PASSWORD=...`, and private key blocks. It runs in the browser before the message is sent, and a toast says how many values were masked. It runs again on the server before a log reaches the workflow or the model. The UI also asks people to paste sample or cleaned logs.

**Why in the browser.** The chat SDK saves each message before the server code sees it, so masking only on the server would still store the raw value. The server pass covers any other client.

**Cost.** Pattern matching misses secrets in unusual formats and can occasionally mask a harmless value. That is why the warning stays next to the input.

---

## D16. Remove the MCP client kept from the starter template

**Status:** Accepted

**Context.** The starter template lets any visitor connect an outside MCP server by URL, and its tools are then passed to the chat model. This app does not need it.

**Decision.** Removed the MCP panel, the `addServer` and `removeServer` methods, the OAuth callback and route, and the MCP tools in the chat.

**Why.** It made the Worker connect to any URL a visitor typed and gave the model tools nobody had reviewed, for no benefit to triage. Removing unused features is the cheapest way to reduce what can go wrong.
