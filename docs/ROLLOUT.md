# Rollout plan

How this tool would go from a demo to something an engineering organisation relies on. A tool like this succeeds or fails on trust and adoption, not on the model, so the plan is built around both.

## Who it is for

| User                        | Need                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------- |
| Engineer with a red build   | Know quickly what broke and whether it is their change                             |
| On-call or build sheriff    | Sort many failures fast: real regression, flaky test, or infrastructure            |
| Developer productivity team | See which failures waste the most time across the organisation, and fix the causes |
| Engineering managers        | Know how much time red builds cost their teams, and where to invest                |

## Phases

### Phase 0: one pilot team (2 to 4 weeks)

- Deploy with sign-in and a memory of its own (ROADMAP item 3) for one team that has frequent CI failures.
- Seed memory from that team's last month of fixed failures, taken from chat threads and tickets.
- Engineers paste logs by choice. No process change is required.
- A weekly 15-minute review with the team: which answers were wrong, and why.

**Exit criteria:** engineers use it without being reminded, and most diagnoses are rated correct.

### Phase 1: automatic triage on that team's pipelines

- Add the GitHub App (ROADMAP "Later") so every failed run on the main branch starts the same triage workflow automatically and the result is posted on the pull request.
- Keep the human approval step for saving to memory.

**Exit criteria:** time from a red build to a first useful comment drops clearly, and the team does not ask to turn it off.

### Phase 2: three to five more teams

- Each team gets its own memory, plus a shared organisation-wide memory for infrastructure failures that affect everyone (runner out of memory, registry outages).
- Publish a short guide on writing a good confirmed fix, because memory quality depends on it.

### Phase 3: organisation default

- On by default for all repositories, with an opt-out.
- The insights panel becomes a regular input to developer productivity planning.

## How to measure it

| Metric                            | Why it matters                                          | How                                                              |
| --------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------- |
| Diagnosis accuracy                | Trust; a wrong answer costs more than no answer         | Thumbs up or down on each answer, plus the weekly review         |
| Memory hit rate                   | Shows that repeated failures are being caught           | Share of triages where a past incident matched and was confirmed |
| Time to first useful signal       | The main time saved                                     | Time from failure to a confirmed diagnosis, before and after     |
| Weekly active engineers           | Adoption without pressure                               | Distinct users per week                                          |
| Repeat failures fixed at the root | The long-term goal: fewer red builds, not faster triage | Incidents in the top-10 list that stop recurring after a fix     |

The last metric matters most. Faster triage of the same flaky test every week is a smaller win than removing the flaky test. The insights panel exists to make those repeat offenders visible so a team can choose to fix them.

## Risks and how to handle them

| Risk                                                 | Mitigation                                                                                                                                      |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Confident but wrong diagnoses erode trust            | Always show confidence and quote the log lines used; human approval before anything is saved; weekly review in the pilot                        |
| Memory fills with poor or outdated fixes             | Approval on save; show the date of each match; allow an incident to be edited or retired                                                        |
| Secrets in logs are stored or sent to the model      | Masking in the browser and on the server (DECISIONS.md D15), better detection (ROADMAP item 6); keep data on Cloudflare; set a retention period |
| Engineers stop reading logs and lose debugging skill | Answers quote the exact lines and explain the reasoning, so they teach rather than hide the log                                                 |
| Cost grows with automatic triage on every failure    | Compaction keeps prompts small; triage only failed runs on protected branches at first; track cost per triage                                   |
| Model or provider changes break behaviour            | Evaluation set run on every change (ROADMAP "Later"); unit tests on the stream format (see DECISIONS.md, D6)                                    |
