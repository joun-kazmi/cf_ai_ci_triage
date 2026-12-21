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
