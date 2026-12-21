# cf_ai_ci_triage

An AI agent that triages failing CI/CD builds, running entirely on Cloudflare.

Paste a failing CI log (GitHub Actions, Jenkins, GitLab, or plain test output) into the chat. The agent pulls out the real error lines, checks its memory for similar failures your team has already solved, and returns a category, likely root cause and suggested fix. When you confirm the diagnosis, it saves it (after you approve), so the next engineer who hits the same failure gets the answer right away.

**Live demo:** _coming soon (deploy link)_

## Why this problem

On most teams a red build means someone scrolls through 3,000 lines of log, finds the one error line, and then asks in Slack whether anyone has seen it before. Often someone has, but the answer is stuck in a thread. This agent turns those answers into team memory and does the scrolling for you.

## How it meets the assignment requirements

| Requirement             | How it is built                                                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LLM                     | **Llama 3.3 70B** (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) on Workers AI, using tool calling                                                                                                                                            |
| Workflow / coordination | **Agents SDK** `AIChatAgent` on a **Durable Object** coordinates the chat and the tools. Saving to memory is a human-in-the-loop step (the user must approve). _Planned:_ a **Cloudflare Workflow** for the multi-step triage (see Roadmap) |
| User input via chat     | React chat UI served as Workers static assets, streaming over WebSocket                                                                                                                                                                     |
| Memory / state          | **Durable Object SQLite**: chat history plus an `incidents` table of confirmed diagnoses. _Planned:_ **Vectorize** for semantic search                                                                                                      |

## Documentation

| Document                                 | Contents                                                                           |
| ---------------------------------------- | ---------------------------------------------------------------------------------- |
| [docs/DESIGN.md](./docs/DESIGN.md)       | Components, request flow, log parsing, data model, tools, prompt, security, limits |
| [docs/DECISIONS.md](./docs/DECISIONS.md) | Design decisions with the reasons and trade-offs behind each                       |
| [docs/TESTING.md](./docs/TESTING.md)     | Unit tests, live test script, and results of the first live run                    |
| [docs/ROADMAP.md](./docs/ROADMAP.md)     | Next steps (Workflow, Vectorize, deploy) and what done looks like                  |
| [docs/ROLLOUT.md](./docs/ROLLOUT.md)     | How to roll this out to an engineering organisation, metrics and risks             |
| [PROMPTS.md](./PROMPTS.md)               | AI prompts used to build the project                                               |

## Architecture

```
Browser (React chat)
   │  WebSocket
   ▼
Worker ── routeAgentRequest ──► ChatAgent (Durable Object, one per user/session)
                                   │
                                   ├─ Llama 3.3 on Workers AI (streamText + tools)
                                   │
                                   ├─ tool: extractFailureSignature  → deterministic log parser (src/triage.ts)
                                   ├─ tool: searchPastIncidents      → SQLite incidents table, similarity ranking
                                   ├─ tool: saveIncident             → needs user approval, then INSERT
                                   └─ tool: getFailureStats          → GROUP BY category
```

### Design decisions

- **Parse the log in code, reason with the LLM.** Finding error lines, failing test names and exit codes is done by `src/triage.ts` with regular expressions. This is fast, free and testable. The LLM gets clean signals and does what it is good at: explaining the cause and suggesting a fix.
- **Long logs are compacted before they reach the model.** CI logs can be thousands of lines. `compactLog` keeps the head, the tail and each error line with two lines of context, and drops the rest, so a large log fits in the model's context window.
- **Signatures are normalized.** IP addresses, ids, hashes, line numbers and file paths change between runs, so they are replaced with placeholders. This lets two runs of the same failure match each other.
- **A human approves every write to memory.** A wrong diagnosis saved to memory would mislead the next engineer, so `saveIncident` uses `needsApproval` and the user must confirm it in the UI.
- **A small fix for doubled streaming output.** In live testing, Llama 3.3 replies and tool arguments arrived doubled ("npmnpm ERR ERR!!"), so every tool call failed. The cause: each streamed chunk from Workers AI carries every piece twice, in the OpenAI-style `choices[0].delta` and in legacy top-level `response` / `tool_calls` fields, and `workers-ai-provider` 3.x reads both. `src/ai-stream-fix.ts` wraps the AI binding and drops the legacy copy. It has unit tests built from the real chunk shape.
- **One Durable Object per session.** This gives strong consistency for state and memory without a separate database. A team-wide memory would move the incidents table to a shared Durable Object or D1 (see Roadmap).

## Running it locally

Requirements: Node.js 20 or newer (tests use Node 24's built-in TypeScript support), and a free Cloudflare account. Workers AI has no local simulator, so local development calls the real model through your account.

```bash
npm install
npx wrangler login     # once, opens a browser to log in to Cloudflare
npm run dev
```

Open http://localhost:5173 and click **Try a sample failing log**, or paste your own CI log.

Things to try:

- Paste a log with `npm ERR! ERESOLVE`. It should match a past dependency incident from memory.
- Paste a log ending in `exit code 137`. It should be diagnosed as out of memory, not a code bug.
- Confirm a diagnosis and approve the save, then paste a similar log. It should now be found in memory.
- Ask "What breaks our builds most often?"

## Deploying

```bash
npm run deploy
```

## Tests

```bash
npm test         # unit tests for the log parser (Node test runner)
npm run check    # format, lint and type check
```

## Project structure

```
src/
  server.ts    # ChatAgent: system prompt, tools, SQLite memory
  triage.ts    # Log parsing: signatures, normalization, compaction, similarity
  seed.ts      # Sample past incidents so memory is not empty in a demo
  ai-stream-fix.ts  # Removes duplicated chunks from the Workers AI stream
  app.tsx      # Chat UI (Kumo components)
test/
  triage.test.ts
  ai-stream-fix.test.ts
docs/          # Design, decisions, testing, roadmap, rollout
```

## Roadmap

Next up: move the triage steps into a Cloudflare Workflow with a durable approval step, add Vectorize for semantic matching, and deploy. Details in [docs/ROADMAP.md](./docs/ROADMAP.md).

## Credits

Built from the [Cloudflare agents-starter](https://github.com/cloudflare/agents-starter) template (MIT). AI-assisted coding was used; prompts are in [PROMPTS.md](./PROMPTS.md).
