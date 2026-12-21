# Roadmap

Ordered by value for the effort. Each item says what done looks like.

## Now: complete the assignment

### 1. Triage as a Cloudflare Workflow

Move the fixed triage steps out of the prompt and into a `TriageWorkflow` built on the Agents SDK `AgentWorkflow`.

```
step.do("extract")    → extractSignature(log)
step.do("search")     → findSimilar(headline)
step.do("diagnose")   → Llama 3.3, non-streaming, JSON output
reportProgress()      → chat shows each step as it finishes
waitForApproval()     → engineer confirms or corrects in the chat
step.do("save")       → insert incident (and its vector, see item 2)
```

- The chat agent starts the Workflow with `runWorkflow` and relays progress to the UI through `onWorkflowProgress`.
- The Approve / Reject buttons call `approveWorkflow` / `rejectWorkflow`.
- The diagnosis step asks for JSON output in one non-streaming call, so it does not depend on streamed tool calls at all.

**Done when** a pasted log shows step-by-step progress in the chat, survives a dev server restart while waiting for approval, and saves only after approval.

### 2. Vectorize memory

- Create a Vectorize index (768 dimensions for `@cf/baai/bge-base-en-v1.5`, cosine metric).
- On save, embed the headline plus key lines and upsert with the SQLite incident id as the vector id.
- On search, query the index for the top 3 and load details from SQLite.
- Keep the current word-overlap search as a fallback when the index is not configured.

**Done when** `Cannot find module 'x'` matches a stored `ModuleNotFoundError: No module named 'x'` incident.

### 3. Deploy and record a demo

- `npm run deploy`, add the live URL to the README.
- Record a 2-minute demo: sample log, approve a save, a similar log matched from memory.

## Next: make it useful for a real team

### 4. Team-wide memory

Route all sessions in a team to one shared memory, either a single named Durable Object per team or a D1 database. Chats stay per user; incidents become shared.

### 5. Fetch logs from a CI run URL

Accept a GitHub Actions run or job URL and fetch the failed job's log with a GitHub token stored as a Worker secret. This removes copy and paste, which is the biggest friction today.

### 6. Secret redaction

Before a log is stored or sent to the model, mask values that look like tokens, keys, passwords in URLs, and internal hostnames.

### 7. Insights panel

A view of failures by category over time, the most repeated incidents, and flaky tests that keep coming back. This turns individual triage into data an engineering manager can act on (see ROLLOUT.md).

## Later

- **Push instead of pull:** a GitHub App or webhook that triages a failed run automatically and posts the result on the pull request.
- **Feedback on answers:** thumbs up or down on each diagnosis, used to measure accuracy and pick prompt changes.
- **Evaluation set:** 50 to 100 real logs with known categories, scored on every model or prompt change.
- **Model choice:** compare Llama 3.3 against newer Workers AI models on the evaluation set before switching.
