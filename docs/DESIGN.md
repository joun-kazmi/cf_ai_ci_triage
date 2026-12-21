# Design

This document describes how CI Triage works today: its components, how a request flows through them, the data it stores, and its limits. Planned changes are in [ROADMAP.md](./ROADMAP.md). The reasons behind the main choices are in [DECISIONS.md](./DECISIONS.md).

## Goal

When a CI build fails, an engineer should get from "the build is red" to "I know what broke and what to do" in under a minute, without reading the whole log or asking in chat whether anyone has seen it before.

Success looks like:

- The real error line is found, even in a log of thousands of lines.
- A failure the team has already solved is matched to its known fix.
- A new failure gets a reasoned diagnosis that quotes the log lines it is based on.
- Every confirmed answer makes the next triage better, and nothing is saved without a person approving it.

## Components

```
┌──────────────────────────┐
│ Browser: React chat UI   │  src/app.tsx (Kumo components)
└────────────┬─────────────┘
             │ WebSocket (Agents SDK, auto-reconnect)
┌────────────▼─────────────┐
│ Worker entry             │  src/server.ts: routeAgentRequest()
└────────────┬─────────────┘
             │ one Durable Object per session
┌────────────▼──────────────────────────────────────────────┐
│ ChatAgent (AIChatAgent on a Durable Object)                │
│                                                            │
│  onChatMessage()                                           │
│   ├─ compactForModel()  shrink long pasted logs            │
│   ├─ streamText()       Llama 3.3 70B with 4 tools         │
│   │    ├─ extractFailureSignature  → src/triage.ts         │
│   │    ├─ searchPastIncidents      → SQLite + similarity   │
│   │    ├─ saveIncident (approval)  → SQLite INSERT         │
│   │    └─ getFailureStats          → SQLite GROUP BY       │
│   └─ withToolCallFix(env.AI)  stream fix, src/ai-stream-fix│
│                                                            │
│  Durable Object SQLite: chat messages + incidents table    │
└────────────┬───────────────────────────────────────────────┘
             │ AI binding
┌────────────▼─────────────┐
│ Workers AI               │  @cf/meta/llama-3.3-70b-instruct-fp8-fast
└──────────────────────────┘
```

| Component    | File                   | Responsibility                                                                      |
| ------------ | ---------------------- | ----------------------------------------------------------------------------------- |
| Chat UI      | `src/app.tsx`          | Chat input, streaming replies, tool call cards, approval buttons, sample log button |
| Worker entry | `src/server.ts`        | Routes `/agents/*` requests to the right Durable Object                             |
| ChatAgent    | `src/server.ts`        | Holds the conversation, runs the model, exposes tools, owns memory                  |
| Log parser   | `src/triage.ts`        | Pure functions: signature extraction, normalization, compaction, similarity         |
| Seed data    | `src/seed.ts`          | Ten sample incidents loaded on first start so a demo has memory to search           |
| Stream fix   | `src/ai-stream-fix.ts` | Removes duplicated fields from the Workers AI stream (see DECISIONS.md, D6)         |

## Request flow

A typical triage takes two turns.

**Turn 1: the engineer pastes a log.**

1. The UI sends the message over the WebSocket. The agent stores it in its SQLite message table.
2. `compactForModel` shrinks any long user message (see "Log compaction" below). The stored message is not changed, so the tools still see the full log.
3. Llama 3.3 receives the system prompt, the compacted history and four tool definitions.
4. Following the system prompt, the model calls `extractFailureSignature`. The tool reads the full text of the latest user message and returns the headline, key lines, failing tests, exit code and category hints.
5. The model calls `searchPastIncidents` with the headline. The tool returns up to three similar past incidents with their confirmed root cause and fix.
6. The model writes the diagnosis in a fixed format (category, confidence, root cause, fix, seen before) and asks whether it is right.

**Turn 2: the engineer confirms or corrects it.**

7. The model calls `saveIncident` with the final values. The tool is marked `needsApproval`, so the call pauses and the UI shows an Approve / Reject card with the exact values.
8. On Approve, the row is inserted into `incidents`. On Reject, nothing is written and the model is told the save was declined.

The model may take at most 8 steps per turn (`stopWhen: stepCountIs(8)`), which stops a confused model from looping on tool calls.

## Log signature extraction

`extractSignature` in `src/triage.ts` turns a raw log into structured signals without using the LLM.

1. **Clean each line.** Remove ANSI colour codes and leading timestamps such as GitHub Actions' `2026-12-20T10:41:09.4410000Z`.
2. **Find key lines.** A line is a key line if it contains an error word (`error`, `failed`, `timeout`, `ECONNRESET`, `exit code 1`) or an error class name (`TypeError`, `AssertionError`, `NullPointerException`). Summary lines such as `0 failed` and questions typed by the user are skipped. At most 12 key lines are kept.
3. **Pick the headline.** Prefer a line that names a specific error (`npm ERR!`, `TypeError:`, `FAIL`, `panic:`), then any key line that is not the generic `Process completed with exit code 1`, then that line as a last resort.
4. **Find failing tests.** Patterns for Jest/Vitest, pytest, Go and Maven Surefire.
5. **Read the exit code** from `exit code N` or `exited with code N`.
6. **Suggest categories** with pattern rules, for example `ERESOLVE` suggests `dependency`, and `exit code 137` or `OOMKilled` suggests `infrastructure`. These hints guide the model but do not decide for it.

## Normalization and matching

Two runs of the same failure rarely produce identical text. IP addresses, ids, temp paths and line numbers change. `normalize` makes them comparable:

| Original                                   | Normalized                               |
| ------------------------------------------ | ---------------------------------------- |
| `connect ECONNRESET 140.82.112.4:443`      | `connect econnreset <n>.<n>.<n>.<n>:<n>` |
| `/home/runner/work/app/src/server.ts:42:7` | `<path>/server.ts:<n>:<n>`               |
| `7f3a9c2e-...` (UUID)                      | `<id>`                                   |
| long hex hash                              | `<hash>`                                 |

`similarity` is the word overlap (Jaccard index) of two normalized lines, ignoring placeholders and very short words. A past incident is returned when the score is at least 0.2, best first, at most three. The search scans the newest 500 incidents in memory, which is fast at this size. Replacing this with Vectorize embeddings is planned (see ROADMAP.md).

## Log compaction

Long logs cost tokens and can overflow the model's context. A user message is compacted when it has more than 150 lines or more than 12,000 characters. `compactLog` keeps:

- the first 20 lines (job and step setup),
- the last 40 lines (where most failures end),
- every key line with 2 lines of context on each side,

and replaces each dropped stretch with `... [N lines omitted] ...`. The result is capped at 12,000 characters. Compaction applies only to what the model sees. The stored message and the `extractFailureSignature` tool always use the full log.

## Data model

All state lives in the Durable Object's built-in SQLite database.

**Chat messages** are managed by `AIChatAgent`. The newest 100 messages are kept (`maxPersistedMessages = 100`).

**`incidents`** is created in `onStart`:

| Column       | Type                 | Notes                                                                                              |
| ------------ | -------------------- | -------------------------------------------------------------------------------------------------- |
| `id`         | INTEGER, primary key | Auto-increment                                                                                     |
| `headline`   | TEXT                 | The main error line as written in the log                                                          |
| `normalized` | TEXT                 | `normalize(headline)`, used for matching                                                           |
| `category`   | TEXT                 | One of `flaky_test`, `dependency`, `infrastructure`, `configuration`, `code_regression`, `unknown` |
| `root_cause` | TEXT                 | Confirmed by a person                                                                              |
| `fix`        | TEXT                 | Confirmed by a person                                                                              |
| `source`     | TEXT                 | `seed` for sample data, `user` for confirmed incidents                                             |
| `created_at` | TEXT                 | SQLite `datetime('now')`                                                                           |

If the table is empty on start, the ten seed incidents are inserted.

## Tools

| Tool                      | Input                                             | Runs                   | Writes? |
| ------------------------- | ------------------------------------------------- | ---------------------- | ------- |
| `extractFailureSignature` | none (reads the latest user message)              | server                 | no      |
| `searchPastIncidents`     | `errorLine: string`                               | server                 | no      |
| `saveIncident`            | `headline`, `category` (enum), `rootCause`, `fix` | server, after approval | yes     |
| `getFailureStats`         | none                                              | server                 | no      |

`extractFailureSignature` takes no input on purpose. Asking the model to copy a long log into a tool argument wastes tokens and invites mistakes, so the tool reads the message directly.

Tools from MCP servers the user connects in the UI are also offered to the model. This comes from the starter template and is not needed for triage.

## Prompt

The system prompt in `src/server.ts` sets out:

- the four steps to follow (extract, search, diagnose, confirm and save),
- the exact answer format,
- rules: quote the log lines used, say what is missing instead of guessing, lead with a known fix when memory matches closely, and treat exit code 137 as memory, not code,
- tone: short and practical, because the reader has a red build.

## Security and privacy

- **No secrets in code.** Workers AI is reached through the `AI` binding. No API keys are stored.
- **Isolation.** Each session has its own Durable Object, so one user's chat and memory are not visible to another.
- **Human approval for writes.** The model cannot write to memory without a person clicking Approve on the exact values.
- **Logs can contain secrets.** CI logs sometimes include tokens or internal hostnames. Today the pasted log is stored in the chat history of that session. Redacting known secret patterns before storage is on the roadmap.
- **Network.** The agent makes no outbound HTTP calls of its own. The only outside calls are to MCP servers that a user adds in the UI.

## Limits today

- Memory is per session, not shared across a team.
- Matching is word overlap, so two descriptions of the same failure in different words do not match.
- The triage steps run inside one chat turn. If the model skips a step, nothing enforces it. The planned Workflow makes the steps explicit and durable.
- Logs must be pasted. Fetching from a CI run URL is not built yet.
