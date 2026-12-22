/**
 * Abuse limits for the public demo. There is no sign-in (DECISIONS.md, D13),
 * so each visitor is identified by IP address and limited with Cloudflare's
 * Rate Limiting binding. The limits are far above what a person does by hand.
 */

/** Pasted logs larger than this are refused before they reach the model */
export const MAX_LOG_CHARS = 500_000;

export const RATE_LIMIT_MESSAGE =
  "Too many requests from your network. Please wait a minute and try again.";

export const LOG_TOO_LARGE_MESSAGE = `That log is too large (over ${MAX_LOG_CHARS.toLocaleString("en-US")} characters). Paste the failing job's log, or the last few thousand lines of it.`;

/** What the agent counts. Chat has its own limiter; triage starts and approvals share one. */
export type LimitedAction = "chat" | "triage" | "approve";

type Limiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

/** Key for one visitor and one action, for example "203.0.113.7:triage" */
export function limitKey(ip: string | null | undefined, action: LimitedAction) {
  return `${ip?.trim() || "unknown"}:${action}`;
}

/**
 * True if the action is allowed. Fails open: if the limiter is missing or
 * errors, the request goes through, so a limiter outage never breaks the app.
 */
export async function isAllowed(
  limiter: Limiter | undefined,
  ip: string | null | undefined,
  action: LimitedAction
): Promise<boolean> {
  if (!limiter) return true;
  try {
    const { success } = await limiter.limit({ key: limitKey(ip, action) });
    return success;
  } catch (error) {
    console.error("Rate limiter failed, allowing the request", error);
    return true;
  }
}
