# cf_ai_ci_triage

An AI agent that triages failing CI/CD builds, running entirely on Cloudflare.

Paste a failing CI log (GitHub Actions, Jenkins, GitLab, or plain test output) into the chat. A durable **Cloudflare Workflow** extracts the real error, searches the team's shared memory in **Vectorize** for failures that were already solved, and asks **Llama 3.3** for a diagnosis with evidence from the log. You review it, correct it if needed, and approve. Only then is it saved, so the next engineer who hits the same failure gets the confirmed fix right away.

**Live demo:** https://cf-ai-ci-triage.joun-kazmi.workers.dev

## Why this problem

On most teams a red build means someone scrolls through 3,000 lines of log, finds the one error line, and then asks in Slack whether anyone has seen it before. Often someone has, but the answer is stuck in a thread. This agent turns those answers into team memory and does the scrolling for you.

## How it meets the assignment requirements

| Requirement             | How it is built                                                                                                                                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LLM                     | **Llama 3.3 70B** (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) on Workers AI: tool calling in chat, JSON-mode diagnosis in the workflow. Embeddings with `@cf/baai/bge-base-en-v1.5`                                                      |
| Workflow / coordination | **Cloudflare Workflows** (`TriageWorkflow`): extract → search memory → diagnose → wait for human approval → save, each a durable, retried step. **Agents SDK** `AIChatAgent` on a **Durable Object** starts runs and relays live progress |
| User input via chat     | React chat UI served as Workers static assets, streaming over WebSocket, with a live triage card (progress, editable diagnosis, Approve / Reject)                                                                                         |
| Memory / state          | **Vectorize**: shared team memory of confirmed incidents. **Durable Object SQLite**: per-session chat history and incident history. **Agent state**: live triage runs synced to the UI                                                    |

## Documentation

| Document                                 | Contents                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| [docs/DESIGN.md](./docs/DESIGN.md)       | Components, workflow steps, memory, data model, tools, prompts, security, limits |
| [docs/DECISIONS.md](./docs/DECISIONS.md) | Design decisions with the reasons and trade-offs behind each                     |
| [docs/TESTING.md](./docs/TESTING.md)     | Unit tests, live test script, and results of the live runs                       |
| [docs/ROADMAP.md](./docs/ROADMAP.md)     | What is next and what done looks like                                            |
| [docs/ROLLOUT.md](./docs/ROLLOUT.md)     | How to roll this out to an engineering organisation, metrics and risks           |
| [PROMPTS.md](./PROMPTS.md)               | AI prompts used to build the project                                             |

## Architecture

```
Browser (React chat + triage card)
   │  WebSocket: chat stream + agent state sync
   ▼
Worker ── routeAgentRequest ──► ChatAgent (Durable Object, one per browser session)
                                   │  pasted log → detected in code → starts the workflow
                                   │  questions → Llama 3.3 with tools
                                   │    getLatestTriage · searchPastIncidents · getFailureStats
                                   │
                                   │  runWorkflow / approveWorkflow / rejectWorkflow
                                   ▼
                              TriageWorkflow (Cloudflare Workflows)
                                1. extract signature      src/triage.ts (code, no model)
                                2. search memory          Vectorize ── fallback: SQLite keyword search
                                3. diagnose               Llama 3.3, JSON mode
                                4. wait for approval      waitForApproval, up to 7 days
                                5. save                   Vectorize upsert + session SQLite
                                   │
                                   └─ reportProgress ──► ChatAgent.setState ──► triage card updates live
```

### Key decisions

Full reasoning in [docs/DECISIONS.md](./docs/DECISIONS.md).

- **Parse the log in code, reason with the LLM.** Error lines, failing tests and exit codes are found with regular expressions, which is fast, free and testable. The model explains the cause and the fix.
- **The triage is a Workflow, not a prompt.** The order of steps is guaranteed by code, each step is retried on its own, and the run survives restarts while it waits for a person.
- **A person approves every write to memory,** and can correct the category, root cause and fix first. A wrong answer saved as "confirmed" would mislead everyone after.
- **Shared memory in Vectorize metadata.** Each incident's diagnosis is stored with its vector, so every session can read every incident while each browser keeps its own private chat.
- **Logs are detected in code, not by the model.** A message with a concrete error or an exit code always starts a triage; questions go to the chat model. In testing, the model sometimes treated a short log as a question.
- **Secrets are masked before they are stored**, in the browser and again on the server. Paste sample or cleaned logs anyway: pattern matching cannot catch every secret.
- **Rate limits instead of a login** for the public demo: per visitor, 20 chat messages, 5 triages and 5 approvals per minute, checked before the model runs (`src/limits.ts`).
- **Fixes for real model behaviour found in live testing:** doubled streaming output from Workers AI (`src/ai-stream-fix.ts`) and categories returned as a list (`normalizeCategory` in `src/diagnose.ts`).

## Running it locally

Requirements: Node.js 20 or newer and a free Cloudflare account. Workers AI and Vectorize have no local simulator, so local development uses the real services through your account.

```bash
npm install
npx wrangler login     # once, opens a browser to log in to Cloudflare
npx wrangler vectorize create ci-incidents --dimensions=768 --metric=cosine   # once
npm run dev
```

Open http://localhost:5173. The first session loads ten sample incidents into Vectorize. New vectors take a minute or two to become searchable, so wait briefly before the first triage.

Things to try:

- Click **Try a sample failing log** (npm `ERESOLVE`). Watch the five steps complete in the triage card, review the diagnosis, then approve or reject.
- Correct the fix before approving, then open the app in a private window (a new session) and paste a similar log. After a minute or two, your saved fix is the top match.
- Paste a log with `Killed` and `exit code 137`. It is diagnosed as out of memory, not a code bug, because the log shows the kill.
- Paste a log that contains a token or a password in a URL. A toast says it was masked, and only `[REDACTED]` is stored.
- Ask a follow-up such as "How sure are you?" The agent answers from the workflow's result.

## Deploying

```bash
npm run deploy
```

## Tests

```bash
npm test         # unit tests (Node test runner with tsx)
npm run check    # format, lint and type check
```

## Project structure

```
src/
  server.ts         # ChatAgent: chat tools, triage state, approve/reject, session SQLite
  workflow.ts       # TriageWorkflow: the five durable steps
  diagnose.ts       # Diagnosis prompt, JSON parsing, category normalization, edits
  memory.ts         # Vectorize: embeddings, search, save, seeding
  triage.ts         # Log parsing: signatures, normalization, compaction, similarity
  ai-stream-fix.ts  # Removes duplicated chunks from the Workers AI stream
  limits.ts         # Per-visitor rate limits and the log size cap
  redact.ts         # Masks tokens, keys and passwords in pasted logs
  seed.ts           # Sample incidents so memory is not empty in a demo
  app.tsx           # Chat UI (Kumo components)
  TriageCard.tsx    # Live triage progress, editable diagnosis, Approve / Reject
test/               # Unit tests for the pure modules
docs/               # Design, decisions, testing, roadmap, rollout
```

## Credits

Built from the [Cloudflare agents-starter](https://github.com/cloudflare/agents-starter) template (MIT). AI-assisted coding was used; prompts are in [PROMPTS.md](./PROMPTS.md).
