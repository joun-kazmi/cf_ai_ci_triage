/**
 * Pure helpers for reading CI logs. No Cloudflare APIs here, so this file can
 * be unit tested with plain Node.
 */

export const CATEGORIES = [
  "flaky_test",
  "dependency",
  "infrastructure",
  "configuration",
  "code_regression",
  "unknown"
] as const;

export type Category = (typeof CATEGORIES)[number];

export type FailureSignature = {
  /** The first line that looks like the real failure */
  headline: string;
  /** Headline with volatile parts (numbers, ids, paths) replaced, used for matching */
  normalized: string;
  /** Up to 12 lines that look like errors, in log order */
  keyLines: string[];
  failingTests: string[];
  exitCode: number | null;
  /** Categories suggested by well-known patterns, strongest first */
  categoryHints: Category[];
  totalLines: number;
};

// ANSI colour codes (ESC [ ... m) that CI runners add to logs
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");
// GitHub Actions / ISO timestamps at the start of a line
const LEADING_TIMESTAMP =
  /^\s*\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\]?\s*/;

// Matches plain words ("error", "failed") and error class names ("TypeError",
// "AssertionError", "NullPointerException"), which have no word boundary before "Error"
const ERROR_LINE =
  /(\b(error|errors|fail|failed|failure|exception|panic|fatal|traceback|timed out|timeout|refused|ECONNRESET|ENOTFOUND|ENOENT|EACCES|ERESOLVE|OOMKilled|out of memory|segmentation fault|exit code [1-9]\d*|exited with code [1-9]\d*|assert)\b|[a-z](Error|Exception)\b|^killed$)/i;

// Lines that name a concrete error, used to pick the headline
const STRONG_ERROR =
  /([a-z](Error|Exception)\b|\bERR!|^error\b|\berror(\[\w+\])?:|^FAIL\b|^FAILED\b|^--- FAIL|panic:|fatal:|Traceback)/i;

// A question the user typed above the pasted log ("Why did this build fail?")
function isQuestion(line: string): boolean {
  return line.endsWith("?") && line.length < 200;
}

// Summary lines such as "0 failed" or "errors: 0" are not failures
const FALSE_POSITIVE =
  /\b(0 (failed|errors?|failures?)|errors?:\s*0|failures?:\s*0|no errors?)\b/i;

const FAILING_TEST_PATTERNS: RegExp[] = [
  /^FAIL\s+(\S+)/, // jest / vitest
  /^FAILED\s+(\S+::\S+)/, // pytest summary
  /^\s*[✕×]\s+(.+?)(?:\s+\(\d+\s*m?s\))?$/, // jest / vitest test line
  /^--- FAIL:\s+(\S+)/, // go test
  /^\[ERROR\]\s+(\S+)\s+Time elapsed.*FAILURE/ // maven surefire
];

const HINT_RULES: Array<{ category: Category; pattern: RegExp }> = [
  {
    category: "infrastructure",
    pattern:
      /(ECONNRESET|ETIMEDOUT|ENOTFOUND|connection (reset|refused)|503 Service Unavailable|502 Bad Gateway|rate limit|429 Too Many Requests|No space left on device|OOMKilled|exit code 137|out of memory|runner .* lost communication|The operation was canceled)/i
  },
  {
    category: "dependency",
    pattern:
      /(ERESOLVE|peer dep|Could not resolve dependency|ModuleNotFoundError|Cannot find module|No matching version|version solving failed|could not find artifact|Failed to resolve|lockfile.*(out of date|needs to be updated)|npm ERR! 404|ImportError)/i
  },
  {
    category: "configuration",
    pattern:
      /(secret.*not (found|set)|environment variable .* (not set|missing)|permission denied|EACCES|Invalid workflow file|unknown flag|invalid configuration|not authorized|403 Forbidden|401 Unauthorized)/i
  },
  {
    category: "flaky_test",
    pattern:
      /(timed out|timeout of \d+ ?ms exceeded|Timeout - Async callback|flaky|retry \d+\/\d+|race condition|StaleElementReferenceException|ElementNotInteractable)/i
  },
  {
    category: "code_regression",
    pattern:
      /(AssertionError|expect\(.*\)\.|Expected .* (to|but)|TypeError|ReferenceError|NullPointerException|undefined is not|cannot read propert|SyntaxError|error TS\d+|compilation failed|panic:)/i
  }
];

export function cleanLine(line: string): string {
  return line.replace(ANSI, "").replace(LEADING_TIMESTAMP, "").trimEnd();
}

/** Replace the parts of a line that change between runs, so two runs of the same failure match */
export function normalize(line: string): string {
  return line
    .toLowerCase()
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
      "<id>"
    )
    .replace(/\b0x[0-9a-f]+\b/g, "<hex>")
    .replace(/\b[0-9a-f]{12,}\b/g, "<hash>")
    .replace(/(?:[a-z]:)?(?:[\\/][\w.@-]+){2,}/g, (path) => {
      // keep only the file name: /home/runner/work/app/src/foo.ts -> <path>/foo.ts
      const parts = path.split(/[\\/]/);
      return `<path>/${parts[parts.length - 1]}`;
    })
    .replace(/\d+(\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractSignature(rawLog: string): FailureSignature {
  const lines = rawLog.split(/\r?\n/).map(cleanLine);
  const keyLines: string[] = [];
  const failingTests = new Set<string>();
  let exitCode: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    for (const pattern of FAILING_TEST_PATTERNS) {
      const match = trimmed.match(pattern);
      if (match) failingTests.add(match[1].trim());
    }

    const exit = trimmed.match(/(?:exit code|exited with code)\s+(\d+)/i);
    if (exit) exitCode = Number(exit[1]);

    if (
      ERROR_LINE.test(trimmed) &&
      !FALSE_POSITIVE.test(trimmed) &&
      !isQuestion(trimmed) &&
      keyLines.length < 12
    ) {
      keyLines.push(trimmed.slice(0, 300));
    }
  }

  // Prefer a specific error ("npm ERR! code ERESOLVE", "TypeError: ...") over a
  // generic one, and "Process completed with exit code 1" least of all
  const headline =
    keyLines.find((l) => STRONG_ERROR.test(l)) ??
    keyLines.find((l) => !/exit code|exited with code/i.test(l)) ??
    keyLines[0] ??
    lines.find((l) => l.trim())?.trim() ??
    "";

  const joined = keyLines.join("\n");
  const categoryHints = HINT_RULES.filter((rule) =>
    rule.pattern.test(joined)
  ).map((rule) => rule.category);

  return {
    headline,
    normalized: normalize(headline),
    keyLines,
    failingTests: [...failingTests].slice(0, 10),
    exitCode,
    categoryHints,
    totalLines: lines.length
  };
}

// Signals that only appear in real logs: a concrete error, a CI error marker
// or an exit code. Plain words such as "failed" are not enough, because people
// write "the build failed again" in a question.
const LOG_SIGNAL =
  /(^\[ERROR\]|##\[error\]|(?:exit code|exited with code)\s+\d+|^killed$|OOMKilled)/i;

/**
 * Decide in code whether a chat message is a pasted CI log, so a log always
 * starts a triage and a question always goes to the chat model. A message is
 * a log when one of its error lines (questions excluded) is a concrete error
 * or names an exit code.
 */
export function looksLikeLog(text: string): boolean {
  const { keyLines, exitCode } = extractSignature(text);
  if (keyLines.length === 0) return false;
  return (
    exitCode !== null ||
    keyLines.some((line) => STRONG_ERROR.test(line) || LOG_SIGNAL.test(line))
  );
}

/**
 * Llama 3.3 on Workers AI has a limited context window, and CI logs can be
 * thousands of lines. Keep the head, the error lines with a little context,
 * and the tail, and drop the rest.
 */
export function compactLog(text: string, maxChars = 12_000): string {
  const lines = text.split(/\r?\n/);
  if (lines.length <= 150 && text.length <= maxChars) return text;

  const keep = new Set<number>();
  for (let i = 0; i < Math.min(20, lines.length); i++) keep.add(i);
  for (let i = Math.max(0, lines.length - 40); i < lines.length; i++)
    keep.add(i);
  lines.forEach((line, i) => {
    if (ERROR_LINE.test(line) && !FALSE_POSITIVE.test(line)) {
      for (
        let j = Math.max(0, i - 2);
        j <= Math.min(lines.length - 1, i + 2);
        j++
      )
        keep.add(j);
    }
  });

  const out: string[] = [];
  let last = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i > last + 1) out.push(`... [${i - last - 1} lines omitted] ...`);
    out.push(cleanLine(lines[i]));
    last = i;
  }
  const result = out.join("\n");
  return result.length > maxChars
    ? `${result.slice(0, maxChars)}\n... [truncated] ...`
    : result;
}

/**
 * Lowest word-overlap score that counts as a match in the keyword fallback.
 * Measured on the sample incidents: real matches scored 0.5 and above, and
 * unrelated pairs up to 0.23 (two logs that both end in "exit code N").
 */
export const KEYWORD_MIN_SCORE = 0.35;

/** Word overlap between two normalized signatures, from 0 to 1 */
export function similarity(a: string, b: string): number {
  const words = (s: string) =>
    new Set(
      s
        .split(/[^a-z<>_]+/)
        .filter(
          (w) => w.length > 2 && !["<n>", "<path>", "the", "and"].includes(w)
        )
    );
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / (wa.size + wb.size - shared);
}
