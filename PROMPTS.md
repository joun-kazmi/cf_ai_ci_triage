# Prompt history

I built this project with an AI coding assistant, as the assignment allows. I set the goal and constraints, chose between the options it proposed, and reviewed every change and every live test result before moving on. Nothing was committed until I asked.

The prompts below are condensed and edited for clarity, with their meaning unchanged. Short confirmations, such as "approved" or "commit and push", are folded into the notes.

## Phase 1: Plan and scaffold

### 1. Plan

> Here is Cloudflare's optional assignment. Propose a plan for how to build it.
>
> _(followed by the full assignment text: build an AI-powered application on Cloudflare with an LLM, workflow/coordination, user input via chat or voice, and memory or state)_

**Outcome:** a plan for a CI failure triage agent aimed at developer productivity: Llama 3.3 on Workers AI, the Agents SDK on Durable Objects, a Workflow with a human approval step, SQLite plus Vectorize memory, and a build order in phases. I approved this direction.

### 2. Build

> Go ahead with the plan. Build it in a new folder.

**Outcome:**

- Scaffolded from the `cloudflare/agents-starter` template.
- Replaced the demo tools with CI triage tools: `extractFailureSignature`, `searchPastIncidents`, `saveIncident` (needs approval), `getFailureStats`.
- Switched the model to `@cf/meta/llama-3.3-70b-instruct-fp8-fast` and wrote the triage system prompt.
- Added `src/triage.ts` (log parsing, normalization, compaction, similarity) and unit tests. The tests found a bug: error class names such as `TypeError` were not detected, and this was fixed.
- Added the SQLite `incidents` table with seed data, and rebranded the UI.

## Phase 2: Test against real services

### 3. Live testing

> Test it live against the real model before building anything else.
>
> The workers.dev onboarding page in the Cloudflare dashboard returns a 404. Use the browser extension to finish the setup.

**Outcome:** logged in with `wrangler login`, confirmed in the dashboard that the account already had a workers.dev subdomain, and restarted the dev server. Live testing in the browser found three bugs, all fixed:

- The parser chose the user's question ("Why did this build fail?") as the main error line. It now skips questions and prefers specific errors such as `npm ERR!` or `TypeError:`.
- Every tool call failed because the arguments arrived doubled. Reading the raw Workers AI stream showed that each chunk carries every piece twice (OpenAI-style `choices[0].delta` plus legacy top-level fields). Added `src/ai-stream-fix.ts` to drop the legacy copy.
- The model's reply text was doubled for the same reason. The same fix covers it.

Live results after the fixes: the sample log matched the stored ERESOLVE incident; a confirmed diagnosis was saved after approval and was the top match for a similar log from another run; an exit code 137 log was diagnosed as out of memory.

## Phase 3: Documentation and repository

### 4. Documentation

> Add documentation beyond the README, such as a design document.

**Outcome:** added `docs/DESIGN.md`, `docs/DECISIONS.md`, `docs/TESTING.md`, `docs/ROADMAP.md` and `docs/ROLLOUT.md`, linked from the README.

### 5. Repository

> Create a public GitHub repository and commit the work so far in a logical order. Before building further, confirm that no commit or file carries AI tool attribution.

**Outcome:** created the public repository with five commits in the order the work was done, each passing checks and tests. While building the history, found that one unit test (skipping the user's question) had never been saved, and added it. Checked the files, history and repository metadata for tool attribution.

## Phase 4: Workflow and Vectorize memory

### 6. Durable workflow and shared memory

> Build the Workflow and Vectorize parts of the plan. Keep working, and do not commit until I ask.

**Outcome:**

- Created the `ci-incidents` Vectorize index and added Vectorize and Workflow bindings.
- Added `TriageWorkflow` (`src/workflow.ts`): extract, search memory, diagnose, wait for approval, save, as durable steps with progress reported to the agent.
- Added `src/memory.ts` (embeddings, search, save, idempotent seeding) and `src/diagnose.ts` (JSON-mode diagnosis, tolerant parsing, edits).
- The chat agent now starts workflows, keeps live triage state, and offers approve and reject. The UI gained a triage card with an editable diagnosis.
- Found that every browser shared one agent instance; each browser now gets its own session, with memory shared through Vectorize.
- Live testing found three more problems, all fixed: seeding missed on the very first start, the model returning the category as a list, and a similarity threshold that let an unrelated match through.
- Unit tests grew to 23. Documentation updated to match. Committed and pushed on my go-ahead.

## Phase 5: Deployment and hardening

### 7. Deploy

> Where will this be deployed? Rename the workers.dev subdomain in the Cloudflare dashboard first, then deploy.

**Outcome:** the subdomain was renamed so the public URL does not contain an email name, and the app was deployed to Cloudflare Workers. Checked the sample triage, Vectorize recall and reject on the live URL.

### 8. Abuse protection

> Should the public demo have a login? What is the minimum if it needs one? Then give me a plan and an effort estimate for rate limits instead.

**Outcome:** compared a login (Cloudflare Access) with per-visitor rate limits. I chose rate limits so reviewers can try the demo without signing in (DECISIONS.md, D13).

- Added `src/limits.ts` and two Rate Limiting bindings: 20 chat messages, 5 triages and 5 approvals per visitor per minute, plus a cap on log size. Unit tests grew to 26.
- Live testing found that telling the model about the limit did not reach the user, so the check moved before the model runs. It also showed that the local simulator resets its counts after about 10 idle seconds, so the limit was verified on the deployed site instead.

### 9. Short logs not triaged

> Fix the issue found during live testing: short logs are not triaged, and the answer then describes an older run.

**Outcome:** log detection moved from the model to code (`looksLikeLog`, DECISIONS.md D14), the `triageLog` tool was removed, and three unit tests were added with the inputs that failed in live testing. Unit tests grew to 29.

### 10. Weak memory matches

> Fix the weak keyword matches shown for new failures.

**Outcome:** scored the sample headlines against the seed incidents (real matches 0.5 and above, unrelated pairs 0.23 or below) and raised the keyword fallback cutoff from 0.2 to 0.35, with a unit test for both cases. Unit tests grew to 30.

## Phase 6: External review

### 11. Review findings

> Here is a review of the project. Check whether each finding holds against the code, and give its priority, complexity and an effort estimate.

**Outcome:** all ten findings matched the code. I kept shared memory as it is, because scoping it to each browser would remove the cross-session recall that shows the product's value, and asked for the recommended set instead.

### 12. Fixes from the review

> Build the recommended set.

**Outcome:**

- Removed the MCP client kept from the starter template (DECISIONS.md, D16).
- Added secret masking in the browser and on the server, with a warning under the chat box (D15).
- Approval edits are checked on the server, the card recovers if approval fails, and the save step uses the workflow id so a retry cannot save a copy.
- The diagnosis prompt treats the log and past incidents as untrusted data, and describes exit code 137 as SIGKILL that needs supporting evidence before blaming memory.
- Memory matches are labelled as samples or saved by a visitor, and the docs describe sessions as anonymous separation, not authenticated privacy.
- Unit tests grew to 36.
