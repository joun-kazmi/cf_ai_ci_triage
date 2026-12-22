# Roadmap

Ordered by value for the effort. Each item says what done looks like.

## Done

- **Triage as a Cloudflare Workflow** with five durable steps and a human approval step that accepts corrections (DECISIONS.md, D8).
- **Vectorize memory** shared across sessions, with seeding and a keyword fallback (D9, D10).
- **Private chat per browser** instead of one shared agent instance (D10).

## Now: finish the assignment

### 1. Deploy and record a demo

- `npm run deploy`, add the live URL to the README.
- Load the page once after deploying so the sample incidents are seeded, and wait a few minutes.
- Record a 2-minute demo: sample log, edit and approve, a similar log in a new window matched from memory.

**Done when** a reviewer can open the URL and complete the README's "Things to try" without setup.

### 2. Run the remaining live tests

Tests 7 to 9 in TESTING.md: stats, a 2,000-line log, and a restart while a run waits for approval.

## Next: make it useful for a real team

### 3. Sign-in and per-team memory

Today any visitor can write to shared memory. Add sign-in (for example Cloudflare Access), store a team id, and use a Vectorize namespace or index per team.

### 4. Team-wide stats

Move incident history from per-session SQLite to D1 so `getFailureStats` and an insights view count the whole team's incidents.

### 5. Fetch logs from a CI run URL

Accept a GitHub Actions run or job URL and fetch the failed job's log with a GitHub token stored as a Worker secret. This removes copy and paste, which is the biggest friction today.

### 6. Secret redaction

Before a log is stored or sent to the model, mask values that look like tokens, keys, passwords in URLs, and internal hostnames.

### 7. Insights panel

Failures by category over time, the most repeated incidents, and flaky tests that keep coming back. This turns individual triage into data an engineering manager can act on (see ROLLOUT.md).

### 8. Edit and retire incidents

A view of memory where a person can correct or retire an outdated incident, so old fixes do not keep coming back.

## Later

- **Push instead of pull:** a GitHub App or webhook that starts the same workflow for every failed run and posts the result on the pull request.
- **Feedback on answers:** thumbs up or down on each diagnosis, used to measure accuracy and pick prompt changes.
- **Evaluation set:** 50 to 100 real logs with known categories, scored on every model or prompt change, and used to tune the similarity threshold.
- **Model choice:** compare Llama 3.3 against newer Workers AI models on the evaluation set before switching.
- **Agent and workflow tests** with `@cloudflare/vitest-pool-workers`.
