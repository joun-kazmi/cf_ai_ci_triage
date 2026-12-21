import type { Category } from "./triage";

/**
 * Sample past incidents loaded the first time an agent starts, so the memory
 * search has something to find in a demo. Each one is marked source = "seed".
 */
export const SEED_INCIDENTS: Array<{
  headline: string;
  category: Category;
  rootCause: string;
  fix: string;
}> = [
  {
    headline:
      'Error: Timeout of 5000ms exceeded. For async tests and hooks, ensure "done()" is called',
    category: "flaky_test",
    rootCause:
      "Integration test waits on a real HTTP call to a staging service that is slow at peak hours.",
    fix: "Mock the staging call in unit tests, or raise the timeout for the integration suite only. Track the flake rate before quarantining."
  },
  {
    headline:
      "npm ERR! code ERESOLVE npm ERR! ERESOLVE unable to resolve dependency tree",
    category: "dependency",
    rootCause:
      "A new major version of a peer dependency was published and the lockfile was regenerated without pinning it.",
    fix: "Pin the peer dependency to the last working major version and commit the lockfile. Add a Renovate rule to group the upgrade."
  },
  {
    headline: "Error: connect ECONNRESET 140.82.112.4:443",
    category: "infrastructure",
    rootCause:
      "Transient network reset while the runner downloaded packages from the registry.",
    fix: "Retry the job. If it repeats, add a registry mirror or cache dependencies between runs."
  },
  {
    headline: "Error: Process completed with exit code 137.",
    category: "infrastructure",
    rootCause:
      "The runner killed the build for using too much memory (exit 137 = SIGKILL, usually OOM) during the webpack production build.",
    fix: "Set NODE_OPTIONS=--max-old-space-size=4096 or move the job to a larger runner."
  },
  {
    headline: "ModuleNotFoundError: No module named 'pydantic_settings'",
    category: "dependency",
    rootCause:
      "pydantic v2 moved BaseSettings into a separate package, and requirements.txt only pinned pydantic.",
    fix: "Add pydantic-settings to requirements.txt and pin pydantic to the same major version."
  },
  {
    headline: "Error: Input required and not supplied: token",
    category: "configuration",
    rootCause:
      "Workflow runs from a fork pull request, where repository secrets are not available.",
    fix: "Skip the publish step on fork pull requests with an if: condition, or use pull_request_target with care."
  },
  {
    headline: "AssertionError: expected 200 to equal 201",
    category: "code_regression",
    rootCause:
      "A refactor of the create endpoint changed the success status code from 201 to 200.",
    fix: "Restore the 201 response in the handler. The test is right; the API contract says 201."
  },
  {
    headline:
      "error TS2339: Property 'userId' does not exist on type 'Session'.",
    category: "code_regression",
    rootCause:
      "The shared Session type was renamed in a library upgrade and one call site was missed.",
    fix: "Update the call site to session.user.id and run tsc in pre-commit to catch this earlier."
  },
  {
    headline:
      "StaleElementReferenceException: stale element reference: element is not attached to the page document",
    category: "flaky_test",
    rootCause:
      "End-to-end test clicks a list item while the list is still re-rendering after a fetch.",
    fix: "Wait for the network request to finish or re-query the element before clicking."
  },
  {
    headline: "No space left on device",
    category: "infrastructure",
    rootCause: "Docker layer cache on a self-hosted runner filled the disk.",
    fix: "Add docker system prune to the runner cleanup job and alert on disk use above 80%."
  }
];
