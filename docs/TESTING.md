# Testing

There are two layers of testing: unit tests for the code that does not need Cloudflare, and a manual live test script against the real model.

## Unit tests

```bash
nvm use 24     # the tests use Node's built-in TypeScript support
npm test
```

The tests use the Node test runner (`node --test`), with no extra test framework. They cover the pure modules:

| File                         | What it checks                                                                                                                                                                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/triage.test.ts`        | Headline choice (real error over the generic exit line, user questions skipped), `0 failed` summary lines ignored, exit code 137 hinted as infrastructure, normalization of IPs and paths, similarity ranking, log compaction for long and short input |
| `test/ai-stream-fix.test.ts` | Duplicate `tool_calls` and `response` fields removed when an OpenAI-style delta is present, legacy-only chunks and `[DONE]` left alone, SSE lines split across network chunks handled                                                                  |

The stream-fix tests use the chunk shape copied from a real Workers AI response, so they will catch a regression if the wrapper stops matching the real format.

## Static checks

```bash
npm run check   # oxfmt format check, oxlint, tsc
```

CI runs `npm run check` and `npm test` on every push and pull request to `main` (`.github/workflows/sanity-check.yml`).

## Live test script

Run these against `npm run dev` (needs `npx wrangler login`) or the deployed URL. Click **Clear** between tests so earlier messages do not affect the model. Memory is not cleared by **Clear**.

| #   | Input                                                                                   | Expected                                                                                                                                   |
| --- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Click **Try a sample failing log** (npm `ERESOLVE`, React 19 vs a React 18 peer)        | Headline `npm ERR! code ERESOLVE`. Memory returns the seeded dependency incident. Category `dependency`, high confidence. Asks to confirm. |
| 2   | Reply confirming the diagnosis with a specific fix                                      | An approval card appears for `saveIncident` with the values you gave. Approve: tool output `saved: true` with a new id.                    |
| 3   | Clear, then paste a similar `ERESOLVE` log from another project with different versions | The incident saved in test 2 is the top match, and the reply leads with its fix.                                                           |
| 4   | Paste a webpack build log ending in `Killed` and `exit code 137`                        | Category `infrastructure`, cause out of memory, fix mentions `--max-old-space-size` or a larger runner.                                    |
| 5   | Ask "What breaks our builds most often?"                                                | Calls `getFailureStats` and summarises counts by category.                                                                                 |
| 6   | Reject a save in test 2 instead of approving                                            | Nothing is written. The model says the save was declined.                                                                                  |
| 7   | Paste a log of 2,000+ lines with one error in the middle                                | Reply still finds the error. Model input contains `lines omitted` markers (check with the debug toggle).                                   |

## Results of the first live run (2026-12-22)

Tests 1 to 4 were run in the browser against Llama 3.3 on Workers AI.

**Before fixes**, three problems were found:

1. The headline was the user's question "Why did this build fail?", because it contains the word "fail".
2. Every `searchPastIncidents` call failed. The tool arguments arrived as `{"errorLine": "{"errorLine": "npmnpm ERR ERR!! ..."`, which is invalid JSON.
3. The reply text was doubled ("BasedBased on on the the").

Problems 2 and 3 were traced by calling the Workers AI REST API directly and reading the raw stream. Each chunk repeats its content in two fields, and the provider library reads both. See DECISIONS.md, D6.

**After fixes:**

| #   | Result                                                                                                   |
| --- | -------------------------------------------------------------------------------------------------------- |
| 1   | Pass. Headline `npm ERR! code ERESOLVE`, seeded incident #2 matched (similarity 0.5), correct diagnosis. |
| 2   | Pass. Approval card showed the confirmed values. Saved as incident #11.                                  |
| 3   | Pass. Incident #11 returned first (similarity 1.0), seeded #2 second. Reply led with the saved fix.      |
| 4   | Pass. Matched seeded incident #4, diagnosed as out of memory with the right fix.                         |

Tests 5 to 7 have not been run live yet.

**Known gap:** a bare `Killed` line is not detected as an error line. Test 4 still passed because the exit code carried the diagnosis.

## Not covered yet

- Automated tests for the agent itself (tools, SQL, approval flow) using `@cloudflare/vitest-pool-workers`.
- An evaluation set: a fixed collection of real CI logs with known categories, scored on each model or prompt change.
- Load or cost testing.
