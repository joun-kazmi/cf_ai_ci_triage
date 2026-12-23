/**
 * Mask common secrets in pasted CI logs before they are stored or sent to the
 * model. It runs in the browser before a message is sent, so the raw value is
 * never saved, and again on the server before a log reaches the workflow or
 * the model. Pattern matching cannot catch every secret, so the UI also asks
 * people to paste sample or cleaned logs (DECISIONS.md, D15).
 */

const MASK = "[REDACTED]";

type Rule = { name: string; pattern: RegExp; replace: string };

const RULES: Rule[] = [
  {
    name: "private key",
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: MASK
  },
  {
    name: "GitHub token",
    pattern: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: MASK
  },
  {
    name: "AWS access key",
    pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: MASK
  },
  {
    name: "Slack token",
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: MASK
  },
  {
    name: "npm token",
    pattern: /\bnpm_[A-Za-z0-9]{30,}\b/g,
    replace: MASK
  },
  {
    name: "Google API key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: MASK
  },
  {
    name: "Stripe key",
    pattern: /\b[sr]k_(live|test)_[A-Za-z0-9]{16,}\b/g,
    replace: MASK
  },
  {
    name: "JWT",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    replace: MASK
  },
  {
    name: "authorization header",
    pattern: /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    replace: `$1 ${MASK}`
  },
  {
    name: "password in URL",
    pattern: /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi,
    replace: `$1${MASK}@`
  },
  {
    name: "secret assignment",
    pattern:
      /\b([A-Za-z0-9_]*(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|private[_-]?key))(["']?\s*[=:]\s*["']?)[^\s"',;]{6,}/gi,
    replace: `$1$2${MASK}`
  }
];

export type RedactionResult = { text: string; count: number };

export function redactSecrets(input: string): RedactionResult {
  let count = 0;
  let text = input;
  for (const rule of RULES) {
    text = text.replace(rule.pattern, (...args) => {
      const match = args[0] as string;
      if (match.includes(MASK)) return match;
      count++;
      // Rebuild the replacement with the rule's capture groups
      return match.replace(
        new RegExp(rule.pattern.source, rule.pattern.flags.replace("g", "")),
        rule.replace
      );
    });
  }
  return { text, count };
}
