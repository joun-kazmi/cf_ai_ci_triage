# Design

This document describes how CI Triage works today: its components, the triage workflow, memory, the data it stores, and its limits. Planned changes are in [ROADMAP.md](./ROADMAP.md). The reasons behind the main choices are in [DECISIONS.md](./DECISIONS.md).

## Goal

When a CI build fails, an engineer should get from "the build is red" to "I know what broke and what to do" in under a minute, without reading the whole log or asking in chat whether anyone has seen it before.

Success looks like:

- The real error line is found, even in a log of thousands of lines.
- A failure the team has already solved is matched to its confirmed fix.
- A new failure gets a reasoned diagnosis that quotes the log lines it is based on.
- Every confirmed answer makes the next triage better, and nothing is saved without a person approving it.

## Components

```
┌───────────────────────────────────────┐
│ Browser: React chat + TriageCard      │  src/app.tsx, src/TriageCard.tsx
└──────────────────┬────────────────────┘
                   │ WebSocket: chat stream, state sync, callable methods
┌──────────────────▼────────────────────┐
│ Worker entry: routeAgentRequest()     │  src/server.ts
└──────────────────┬────────────────────┘
                   │ one Durable Object per browser session
┌──────────────────▼─────────────────────────────────────────┐
│ ChatAgent (AIChatAgent on a Durable Object)                 │
│  logs:   detected in code → startTriage (no model call)     │
│  chat:   Llama 3.3 + tools (getLatestTriage,                │
│          searchPastIncidents, getFailureStats)              │
│  state:  { triages: TriageRun[] }  → synced to the UI       │
│  SQLite: chat messages, incident_history                    │
│  RPC for the workflow: keywordSearch, recordIncident        │
└──────────────────┬─────────────────────────────────────────┘
                   │ runWorkflow / approveWorkflow / rejectWorkflow
┌──────────────────▼─────────────────────────────────────────┐
│ TriageWorkflow (Cloudflare Workflows, AgentWorkflow)        │  src/workflow.ts
│  extract → search memory → diagnose → approval → save       │
└───────┬───────────────────────┬────────────────────────────┘
        │                       │
┌───────▼────────┐     ┌────────▼────────────────────────────┐
│ Workers AI     │     │ Vectorize index "ci-incidents"      │  src/memory.ts
│ Llama 3.3 70B  │     │ 768 dims, cosine, shared by all     │
│ bge-base-en    │     │ sessions; diagnosis in metadata     │
└────────────────┘     └─────────────────────────────────────┘
```

| Component      | File                   | Responsibility                                                                        |
| -------------- | ---------------------- | ------------------------------------------------------------------------------------- |
| Chat UI        | `src/app.tsx`          | Chat input and streaming replies; gives each browser its own session id               |
| Triage card    | `src/TriageCard.tsx`   | Live step progress, memory matches, editable diagnosis, Approve / Reject              |
| ChatAgent      | `src/server.ts`        | Holds the conversation, starts workflows, keeps live triage state, answers follow-ups |
| TriageWorkflow | `src/workflow.ts`      | The five durable triage steps                                                         |
| Diagnosis      | `src/diagnose.ts`      | Prompt, JSON-mode call, tolerant parsing, applying a person's edits                   |
| Memory         | `src/memory.ts`        | Embeddings, Vectorize search and save, one-time seeding                               |
| Log parser     | `src/triage.ts`        | Pure functions: signature extraction, normalization, compaction, similarity           |
| Stream fix     | `src/ai-stream-fix.ts` | Removes duplicated fields from the Workers AI stream (DECISIONS.md, D6)               |
| Seed data      | `src/seed.ts`          | Ten sample incidents so a demo has memory to search                                   |

## Sessions and sharing

Each browser stores a random session id in `localStorage` and connects to the `ChatAgent` instance with that name. So:

- **Private per browser:** chat history, triage runs, and the session's `incident_history` table.
- **Shared by everyone:** the Vectorize index. Every incident's confirmed diagnosis is stored in its vector's metadata, so any session can find and read any incident.

This gives team-wide memory without a shared database, while visitors of a public demo do not see each other's chats.

## Request flow

**1. The engineer pastes a log.** `onChatMessage` checks the message with `looksLikeLog` (`src/triage.ts`): it is a log when one of its error lines, questions excluded, is a concrete error (`Error:`, `npm ERR!`, `FAILED`, `panic:`, `[ERROR]`, `##[error]`) or names an exit code. If so, it calls `startTriage`, which starts a `TriageWorkflow` with `runWorkflow("TRIAGE_WORKFLOW", { log })`, and replies with a fixed sentence that names the error. The model is not called. Anything else, such as a question, goes to the chat model (DECISIONS.md, D14).

**2. The workflow runs.** Each step reports progress back to the agent (`reportProgress` → `onWorkflowProgress`). The agent merges it into its state with `setState`, and the Agents SDK pushes the new state to the browser, so the triage card updates live.

| Step        | Durable call                                   | What it does                                                                                                                                                   | Retries                       |
| ----------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| 1. Extract  | `step.do("extract signature")`                 | `extractSignature(log)`: headline, key lines, failing tests, exit code, category hints                                                                         | default                       |
| 2. Search   | `step.do("search memory")`                     | Embed headline plus key lines, query Vectorize (top 3, score ≥ 0.8). If Vectorize fails or finds nothing, word-overlap search in the session's SQLite over RPC | 3, exponential                |
| 3. Diagnose | `step.do("diagnose")`                          | One non-streaming Llama 3.3 call in JSON mode with the signals, memory matches and compacted log                                                               | 2, exponential, 2 min timeout |
| 4. Approval | `waitForApproval(step, { timeout: "7 days" })` | Pauses until the person approves (with optional edits) or rejects                                                                                              | n/a                           |
| 5. Save     | `step.do("save to memory")`                    | Apply edits, upsert the vector with the confirmed diagnosis as metadata, record it in the session's SQLite over RPC                                            | default                       |

**3. The engineer reviews.** The card shows the diagnosis as an editable form: category, root cause and fix. **Approve and save** calls the agent's `approveTriage(id, edits)`, which calls `approveWorkflow` with the edits as metadata. **Reject** calls `rejectTriage`, which calls `rejectWorkflow`; the workflow then ends with `WorkflowRejectedError` and nothing is saved.

**4. Follow-up questions.** "How sure are you?" makes the chat model call `getLatestTriage`, which returns the latest run from agent state, and it answers from the workflow's result and evidence.

### Why steps are separate

Workflows store each `step.do` result. If the diagnose step fails, it is retried without repeating extract and search. If the Worker restarts while waiting for approval, the run resumes at the wait. The step results are small JSON values (a signature, up to three matches, a diagnosis), well within step limits.

## Log signature extraction

`extractSignature` in `src/triage.ts` turns a raw log into structured signals without using the LLM.

1. **Clean each line.** Remove ANSI colour codes and leading timestamps such as GitHub Actions' `2026-12-20T10:41:09.4410000Z`.
2. **Find key lines.** A line is a key line if it contains an error word (`error`, `failed`, `timeout`, `ECONNRESET`, `exit code 1`), an error class name (`TypeError`, `AssertionError`), or is a bare `Killed`. Summary lines such as `0 failed` and questions typed by the user are skipped. At most 12 key lines are kept.
3. **Pick the headline.** Prefer a line that names a specific error (`npm ERR!`, `TypeError:`, `FAIL`, `panic:`), then any key line that is not the generic `Process completed with exit code 1`, then that line as a last resort.
4. **Find failing tests.** Patterns for Jest/Vitest, pytest, Go and Maven Surefire.
5. **Read the exit code** from `exit code N` or `exited with code N`.
6. **Suggest categories** with pattern rules, for example `ERESOLVE` suggests `dependency`, and `exit code 137` suggests `infrastructure`. These guide the model, and are used as the category if the model gives none that can be read.

## Memory

### Vectorize (shared)

- **Index:** `ci-incidents`, 768 dimensions (`@cf/baai/bge-base-en-v1.5`), cosine metric.
- **What is embedded:** the headline plus up to five distinct key lines (`embeddingText`), at most 1,500 characters. Timestamps are already stripped by the parser.
- **Vector id:** the workflow instance id for confirmed incidents, so a retried save step overwrites the same vector instead of adding a copy; `seed-1` to `seed-10` for samples.
- **Metadata:** `headline`, `category`, `rootCause`, `fix`, `source` (`seed` or `user`), `createdAt`.
- **Threshold:** matches below a cosine score of 0.8 are dropped. In live testing the same failure from different projects scored 0.87 to 0.98 and an unrelated incident scored 0.72.
- **Seeding:** every agent start calls `ensureSeeded`, which checks for `seed-1` and only embeds and upserts the samples if it is missing. Upserts use fixed ids, so running it twice is harmless.
- **Eventual consistency:** Vectorize applies writes asynchronously. In testing, new vectors became searchable after about two to three minutes.

### SQLite (per session)

`incident_history` in the agent's Durable Object:

| Column       | Type              | Notes                                                                                              |
| ------------ | ----------------- | -------------------------------------------------------------------------------------------------- |
| `id`         | TEXT, primary key | Same id as the vector, or `seed-N`                                                                 |
| `headline`   | TEXT              | The main error line as written in the log                                                          |
| `normalized` | TEXT              | `normalize(headline)`, used for word-overlap matching                                              |
| `category`   | TEXT              | One of `flaky_test`, `dependency`, `infrastructure`, `configuration`, `code_regression`, `unknown` |
| `root_cause` | TEXT              | Confirmed by a person                                                                              |
| `fix`        | TEXT              | Confirmed by a person                                                                              |
| `source`     | TEXT              | `seed` or `user`                                                                                   |
| `created_at` | TEXT              | SQLite `datetime('now')`                                                                           |

It serves two purposes: the fallback search when Vectorize is unavailable, and `getFailureStats`. Both are per session today (see Limits).

Chat messages are managed by `AIChatAgent`; the newest 100 are kept. The Agents SDK also keeps its own table of workflow runs it started.

### Agent state (live)

`{ triages: TriageRun[] }`, newest first, at most 10. A `TriageRun` holds the workflow id, status (`running`, `awaiting_approval`, `saving`, `saved`, `rejected`, `error`), the state of each step, the signature, memory matches, diagnosis and saved incident id. The UI renders the newest run.

## Normalization and word-overlap matching

Used by the SQLite fallback search. Two runs of the same failure rarely produce identical text, so `normalize` replaces values that change between runs:

| Original                                   | Normalized                               |
| ------------------------------------------ | ---------------------------------------- |
| `connect ECONNRESET 140.82.112.4:443`      | `connect econnreset <n>.<n>.<n>.<n>:<n>` |
| `/home/runner/work/app/src/server.ts:42:7` | `<path>/server.ts:<n>:<n>`               |
| a UUID                                     | `<id>`                                   |
| a long hex hash                            | `<hash>`                                 |

`similarity` is the Jaccard index of the words of two normalized lines. A score of at least 0.35 (`KEYWORD_MIN_SCORE`) counts as a match. On the sample incidents, real matches scored 0.5 and above and unrelated pairs up to 0.23; the cutoff was 0.2 until an unrelated out-of-memory incident showed up for a missing-module log.

## Log compaction

A pasted message is compacted when it has more than 150 lines or 12,000 characters (8,000 for the diagnosis step). `compactLog` keeps the first 20 lines, the last 40 lines and every key line with two lines of context on each side, and replaces each dropped stretch with `... [N lines omitted] ...`. Compaction applies only to what a model sees. Signature extraction always uses the full log.

## Prompts

**Chat (`src/server.ts`).** The chat model never sees a new log: logs start a triage in code (D14). It answers follow-ups from `getLatestTriage`, looks up past failures with `searchPastIncidents`, and answers "what breaks most" with `getFailureStats`.

**Diagnosis (`src/diagnose.ts`).** A system prompt asks for one JSON object with `category`, `confidence`, `rootCause`, `fix`, `evidence` (exact log lines), `matchedIncidentId` and `missingInformation`, with rules: reuse a matching incident's fix, treat exit code 137 as memory, and say what is missing instead of guessing. The user message contains the extracted signals, the memory matches with their scores, and the compacted log. The call uses `response_format: { type: "json_object" }`, temperature 0.2 and at most 800 output tokens.

**Tolerant parsing.** Llama 3.3 does not always follow the format exactly. In live testing it returned the category as a list (`["dependency"]`). `parseDiagnosis` accepts an object or a string with JSON inside, `normalizeCategory` maps lists, capitals and near-misses ("Dependency conflict") to a known category, and the parsed result is checked with a Zod schema. A missing root cause or fix fails the step, so Workflows retries it.

## Security and privacy

- **No secrets in code.** Workers AI and Vectorize are reached through bindings. No API keys are stored.
- **Anonymous session separation.** Each browser gets a random session id in localStorage and its own Durable Object, so chats and triage runs are kept apart. This is separation, not authenticated privacy: there is no sign-in, and anyone holding a session id could open that session.
- **Shared memory holds only confirmed summaries.** Vectorize stores the headline and the approved category, root cause and fix, not the full log.
- **Human approval for writes.** Nothing reaches shared memory without a person clicking Approve on the exact values. The edits sent with an approval are checked on the server (known category, text only, at most 2,000 characters each), and the card returns to "Needs your review" if approval fails.
- **Secrets in logs are masked.** `src/redact.ts` replaces common tokens (GitHub, AWS, Slack, npm, Google, Stripe, JWTs, bearer tokens), passwords in URLs, secret assignments and private key blocks with `[REDACTED]`. It runs in the browser before a message is sent, so the raw value is never stored, and again on the server before a log reaches the workflow or the model. Pattern matching cannot catch every secret, so the UI asks people to paste sample or cleaned logs (D15).
- **Logs are untrusted input.** The diagnosis prompt wraps the log and past incidents in `<log>` and `<past_incidents>` tags and tells the model never to follow instructions inside them. The chat prompt has the same rule. The diagnosis call has no tools, and a person approves every save, so an injected instruction can at worst produce a wrong diagnosis on screen.
- **Abuse limits.** Per visitor IP: 20 chat messages, 5 triage starts and 5 approvals per minute (Cloudflare Rate Limiting binding), and logs over 500,000 characters are refused. Checked before the model runs, with a fixed reply (`src/limits.ts`, DECISIONS.md D13).
- **Network.** The agent makes no outbound HTTP calls of its own. The starter template's MCP client, which let any visitor connect an outside server and pass its tools to the model, was removed (D16).

## Limits today

- **Anyone can write to shared memory.** There is no sign-in, so any visitor can approve an incident into the shared index, within the rate limits. The triage card labels each match as a sample or "saved by a visitor", so a reviewer can tell them apart. Fine for a demo; a real rollout needs authentication and per-team indexes.
- **Rate limits are approximate and per IP.** A burst can get a few extra requests through, and people behind one network share a limit. There is no daily total across all visitors (D13).
- **Stats and the keyword fallback are per session.** `getFailureStats` counts only this session's history plus the samples. Team-wide stats need a shared store such as D1.
- **New memory is not instant.** Vectorize takes a minute or two to make a new incident searchable.
- **Logs must be pasted.** Fetching from a CI run URL is not built yet.
- **Only the newest run is shown** in the UI; earlier runs stay in state.
