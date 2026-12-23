# Testing

There are two layers of testing: unit tests for the code that does not need Cloudflare, and a manual live test script against the real model, Vectorize and Workflows.

## Unit tests

```bash
npm test
```

The tests use the Node test runner (`node --test`) with `tsx` to load TypeScript. They cover the pure modules:

| File                         | What it checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/triage.test.ts`        | Headline choice (real error over the generic exit line, user questions skipped), `0 failed` summary lines ignored, a bare `Killed` line detected, exit code 137 hinted as infrastructure, logs told apart from questions (one-line logs from live testing accepted; questions and plain sentences rejected), normalization of IPs and paths, similarity ranking, the keyword cutoff (a real match kept, the unrelated 0.23 pair from live testing dropped), log compaction                                                                                                                       |
| `test/ai-stream-fix.test.ts` | Duplicate `tool_calls` and `response` fields removed when an OpenAI-style delta is present, legacy-only chunks and `[DONE]` left alone, SSE lines split across network chunks handled                                                                                                                                                                                                                                                                                                                                                                                                            |
| `test/redact.test.ts`        | Token formats (GitHub, AWS, Slack, JWT), passwords in URLs, secret assignments and private key blocks masked while the rest of the line is kept; ordinary CI error lines that mention "token" or "secret" left alone                                                                                                                                                                                                                                                                                                                                                                             |
| `test/limits.test.ts`        | Limit keys per visitor and action, a visitor blocked after the limit while other actions and visitors are not, failing open when the limiter is missing or errors                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `test/diagnose.test.ts`      | Diagnosis parsing from an object, from text and from a code fence; categories returned as a list or in other words (`["dependency"]`, "Dependency conflict"); fallback to the log's category hint; answers with no cause or fix rejected; a person's edits applied, blank or invalid edits ignored; embedding text built without duplicates; vectors without a diagnosis skipped; approval edits checked (unknown category, wrong type, over 2,000 characters, extra fields rejected); the diagnosis prompt marks the log and past incidents as untrusted and describes exit code 137 as SIGKILL |

The stream-fix and category tests use the shapes copied from real Workers AI responses, so they catch a regression if the code stops matching real model output.

## Static checks

```bash
npm run check   # oxfmt format check, oxlint, tsc
```

CI runs `npm run check` and `npm test` on every push and pull request to `main` (`.github/workflows/sanity-check.yml`).

## Live test script

Run against `npm run dev` (needs `npx wrangler login` and the Vectorize index) or the deployed URL. Wait a minute or two after the first page load so the sample incidents are searchable.

| #   | Input                                                                                                                                     | Expected                                                                                                                                                                                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Click **Try a sample failing log** (npm `ERESOLVE`, React 19 vs a React 18 peer)                                                          | Chat says triage started. The card ticks through extract, search, diagnose, then shows "Needs your review". Memory shows the seeded `ERESOLVE` incident. Category `dependency`, quoted evidence lines. |
| 2   | Change the fix in the card, then **Approve and save**                                                                                     | Card shows "Saved to memory" with your edited fix. A new vector appears in the index within a few minutes.                                                                                             |
| 3   | Open a new session (private window, or clear `ci-triage-session` in localStorage) and paste a similar `ERESOLVE` log from another project | The incident saved in test 2 is the top match, and the diagnosis reuses its fix.                                                                                                                       |
| 4   | On that run, click **Reject**                                                                                                             | Card shows "Rejected, not saved". The vector count does not change.                                                                                                                                    |
| 5   | Paste a webpack log ending in `Killed` and `exit code 137`                                                                                | Category `infrastructure`, out of memory, fix mentions `--max-old-space-size` or a larger runner. No unrelated matches.                                                                                |
| 6   | Ask "How sure are you that this is memory and not a code bug?"                                                                            | The model calls `getLatestTriage` and answers from the workflow's diagnosis and evidence.                                                                                                              |
| 7   | Ask "What breaks our builds most often?"                                                                                                  | Calls `getFailureStats` and summarises counts by category.                                                                                                                                             |
| 8   | Paste a log of 2,000+ lines with one error in the middle                                                                                  | The error is still found.                                                                                                                                                                              |
| 9   | Restart the dev server while a run waits for approval, then approve                                                                       | The run continues and saves.                                                                                                                                                                           |
| 10  | With the triage limit set to 1, paste several short logs within one minute                                                                | After the first one or two, the chat replies "Too many requests from your network. Please wait a minute and try again." and no workflow starts.                                                        |

## Live run 1: chat-only version (2026-12-22)

Before the Workflow existed, the chat model ran the steps with tools.

**Problems found:**

1. The headline was the user's question "Why did this build fail?", because it contains the word "fail".
2. Every tool call failed: the arguments arrived as `"npmnpm ERR ERR!! ..."`, which is invalid JSON.
3. The reply text was doubled ("BasedBased on on the the").

Problems 2 and 3 were traced by calling the Workers AI REST API directly and reading the raw stream. Each chunk repeats its content in two fields, and the provider library reads both (DECISIONS.md, D6). All three were fixed, after which the sample log, approve-and-save, recall of a saved incident and the exit code 137 case all passed.

## Live run 2: Workflow and Vectorize (2026-12-22)

**Problems found and fixed during the run:**

1. **Seeding did not happen on the very first start.** The first session after adding the new bindings did not write the sample incidents; the index stayed empty. After the dev server reloaded the new code, seeding ran (`seeded: true`) and all 10 vectors appeared. Seeding is idempotent and runs on every agent start, so a missed first attempt is repaired by the next session.
2. **Category came back as `unknown`.** Calling the diagnosis prompt directly showed the model returning `"category": ["dependency"]`, a list. Fixed with `normalizeCategory` plus a fallback to the log's category hint (DECISIONS.md, D12).
3. **An unrelated match got through.** With a 0.7 threshold, an out-of-memory incident (0.72) was listed for a dependency failure. Raised to 0.8 (DECISIONS.md, D9).

**Results:**

| #   | Result                                                                                                                                                            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Pass. All steps completed; the seeded `ERESOLVE` incident matched at 0.96; diagnosis quoted four log lines.                                                       |
| 2   | Pass. Category corrected to `dependency` and fix edited in the card; saved. The vector count went from 10 to 11 after about two to three minutes.                 |
| 3   | Pass. In a new session, the incident saved in test 2 was the top match (0.96) above the seeded one (0.87), and the diagnosis reused the edited fix word for word. |
| 4   | Pass. "Rejected, not saved"; no new vector.                                                                                                                       |
| 5   | Pass. Category `infrastructure`, out of memory, correct fix; one match (seed, 0.98) after the threshold change.                                                   |
| 6   | Pass. Answered from `getLatestTriage`, quoting the evidence lines.                                                                                                |

Tests 7 to 9 have not been run live yet.

## Live run 3: rate limits (2026-12-22)

1. **Locally**, the binding refused a second call in the same minute, but agent requests 15 to 20 seconds apart were all allowed. The local simulator keeps counts in a Durable Object that is shut down after about 10 idle seconds, which resets them (DECISIONS.md, D13).
2. **The first version told the model about the limit** through the `triageLog` result. The model then called other tools and never told the user why nothing started. The check was moved before the model runs, with a fixed reply.
3. **On the deployed site** with the triage limit set to 1: the first two triages started and the third got the fixed reply with no model call. Two got through because the counting is approximate. The limit was then set back to 5 and redeployed.

## Live run 4: short logs (2026-12-22)

**Problem found during live run 3.** One-line logs such as `FATAL: test suite timed out after 600s in job integration-tests, exit code 124` did not start a triage. The model treated them as questions, called `getLatestTriage`, and described the previous npm failure as the cause. Fixed by detecting logs in code (DECISIONS.md, D14).

**Also found:** when Vectorize had no match, the keyword fallback listed an unrelated out-of-memory incident at 0.23 for a missing-module log, because both lines contain "exit code". Scoring the sample headlines against the seed incidents showed real matches at 0.5 and above and unrelated pairs at 0.23 or below, so the keyword cutoff went from 0.2 to 0.35, with a unit test for both pairs.

**Result after the fix (local):** in a new session, the sample log started a triage; the one-line timeout log started its own triage with the fixed reply; "How sure are you about this one?" was answered from the timeout triage (`flaky_test`, medium confidence), not the npm one.

## Live run 5: review fixes (2026-12-23)

After an outside review of the project:

- **MCP removed:** the MCP button and panel are gone from the UI.
- **Secrets:** a log with a fake GitHub token in a clone URL and a password in a database URL showed the toast "Masked 2 secrets before sending". The stored message showed `[REDACTED]` in both places, and the triage ran normally.
- **Labels:** the memory match was labelled "sample".
- **Approval with an edit:** the model chose `dependency` for a refused database connection. The category was corrected to `infrastructure` in the card and approved, and the card showed "Saved to memory". The new vector in the index has the workflow id (`wf_...`) as its id, not a random UUID.

## Not covered yet

- Automated tests for the agent and workflow (state updates, approval, rejection) using `@cloudflare/vitest-pool-workers`.
- An evaluation set: a fixed collection of real CI logs with known categories, scored on every model or prompt change. This is also needed to tune the 0.8 similarity threshold properly.
- Load and cost testing.
