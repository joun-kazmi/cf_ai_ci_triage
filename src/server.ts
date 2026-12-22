import { createWorkersAI } from "workers-ai-provider";
import {
  callable,
  getCurrentAgent,
  routeAgentRequest,
  type Connection,
  type ConnectionContext
} from "agents";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  pruneMessages,
  stepCountIs,
  streamText,
  tool,
  type UIMessage
} from "ai";
import { z } from "zod";
import { compactLog, extractSignature, normalize, similarity } from "./triage";
import { SEED_INCIDENTS } from "./seed";
import { withToolCallFix } from "./ai-stream-fix";
import {
  MODEL,
  type Diagnosis,
  type DiagnosisEdits,
  type MemoryMatch
} from "./diagnose";
import { ensureSeeded, searchMemory } from "./memory";
import type { TriageProgress, TriageResult, TriageStage } from "./workflow";
import {
  LOG_TOO_LARGE_MESSAGE,
  MAX_LOG_CHARS,
  RATE_LIMIT_MESSAGE,
  isAllowed
} from "./limits";

export { TriageWorkflow } from "./workflow";

export type TriageStatus =
  | "running"
  | "awaiting_approval"
  | "saving"
  | "saved"
  | "rejected"
  | "error";

export type TriageRun = {
  id: string;
  status: TriageStatus;
  startedAt: string;
  stages: Partial<Record<TriageStage, "running" | "complete">>;
  headline?: string;
  exitCode?: number | null;
  failingTests?: string[];
  keyLines?: string[];
  matches?: MemoryMatch[];
  memorySource?: "vectorize" | "keyword";
  diagnosis?: Diagnosis;
  incidentId?: string;
  error?: string;
};

export type AgentState = { triages: TriageRun[] };

type IncidentRow = {
  id: string;
  headline: string;
  normalized: string;
  category: string;
  root_cause: string;
  fix: string;
  source: string;
  created_at: string;
};

const MAX_RUNS_IN_STATE = 10;

const SYSTEM_PROMPT = `You are CI Triage, an assistant that helps software engineers understand why a CI/CD build failed and what to do next.

How to respond:
- When the user pastes a CI log, call triageLog exactly once. Then reply in one or two sentences that triage has started, and that the progress, the diagnosis and the Approve / Reject buttons appear in the triage card. Do not diagnose the log yourself; the triage workflow does that.
- When the user asks about the result of a triage (why, how sure, what to do), call getLatestTriage and answer from it. Quote its evidence lines.
- When the user asks whether a failure has been seen before, call searchPastIncidents.
- When the user asks what breaks builds most often, call getFailureStats.

Keep answers short and practical. Engineers read this while a build is red.`;

/** Text of the most recent user message */
function latestUserText(messages: UIMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "user") continue;
    return message.parts
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
  }
  return "";
}

/** True if the text looks like a CI log and not a question */
function looksLikeLog(text: string): boolean {
  return (
    extractSignature(text).keyLines.length > 0 || text.split("\n").length >= 3
  );
}

/** A one-off assistant reply that does not call the model */
function plainReply(text: string): Response {
  return createUIMessageStreamResponse({
    stream: createUIMessageStream({
      execute: ({ writer }) => {
        const id = crypto.randomUUID();
        writer.write({ type: "text-start", id });
        writer.write({ type: "text-delta", id, delta: text });
        writer.write({ type: "text-end", id });
      }
    })
  });
}

/** Per-connection state: the visitor's IP, used as the rate limit key */
type ConnectionInfo = { ip?: string };

/** IP of the visitor behind the current message or RPC call */
function currentIp(): string | undefined {
  const { connection } = getCurrentAgent();
  return (connection?.state as ConnectionInfo | null | undefined)?.ip;
}

/** Shrink long pasted logs before they reach the model, keeping the error lines */
function compactForModel(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) =>
    message.role !== "user"
      ? message
      : {
          ...message,
          parts: message.parts.map((part) =>
            part.type === "text"
              ? { ...part, text: compactLog(part.text) }
              : part
          )
        }
  );
}

export class ChatAgent extends AIChatAgent<Env, AgentState> {
  maxPersistedMessages = 100;
  chatRecovery = true;
  waitForMcpConnections = true;
  initialState: AgentState = { triages: [] };

  onStart() {
    // This session's history of confirmed incidents. Used for stats and as
    // a fallback search when Vectorize is unavailable.
    this.sql`CREATE TABLE IF NOT EXISTS incident_history (
      id TEXT PRIMARY KEY,
      headline TEXT NOT NULL,
      normalized TEXT NOT NULL,
      category TEXT NOT NULL,
      root_cause TEXT NOT NULL,
      fix TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`;

    const [{ count }] = this.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM incident_history`;
    if (count === 0) {
      SEED_INCIDENTS.forEach((seed, i) => {
        this.sql`INSERT INTO incident_history
            (id, headline, normalized, category, root_cause, fix, source)
          VALUES (${`seed-${i + 1}`}, ${seed.headline}, ${normalize(seed.headline)},
                  ${seed.category}, ${seed.rootCause}, ${seed.fix}, 'seed')`;
      });
    }

    // Load the sample incidents into shared memory the first time any
    // session starts. Idempotent, and cheap once done.
    ensureSeeded(this.env).catch((error) =>
      console.error("Seeding Vectorize failed", error)
    );

    this.mcp.configureOAuthCallback({
      customHandler: (result) => {
        if (result.authSuccess) {
          return new Response("<script>window.close();</script>", {
            headers: { "content-type": "text/html" },
            status: 200
          });
        }
        return new Response(
          `Authentication Failed: ${result.authError || "Unknown error"}`,
          { headers: { "content-type": "text/plain" }, status: 400 }
        );
      }
    });
  }

  /** Remember the visitor's IP for rate limiting (see src/limits.ts) */
  onConnect(connection: Connection, ctx: ConnectionContext) {
    const ip = ctx.request.headers.get("cf-connecting-ip") ?? undefined;
    connection.setState({ ip } satisfies ConnectionInfo);
  }

  @callable()
  async addServer(name: string, url: string) {
    return await this.addMcpServer(name, url);
  }

  @callable()
  async removeServer(serverId: string) {
    await this.removeMcpServer(serverId);
  }

  // ---- Triage runs -------------------------------------------------------

  private updateRun(id: string, change: (run: TriageRun) => TriageRun) {
    const runs = this.state.triages;
    const existing = runs.find((r) => r.id === id) ?? {
      id,
      status: "running" as const,
      startedAt: new Date().toISOString(),
      stages: {}
    };
    const updated = change(existing);
    this.setState({
      ...this.state,
      triages: [updated, ...runs.filter((r) => r.id !== id)].slice(
        0,
        MAX_RUNS_IN_STATE
      )
    });
  }

  async startTriage(log: string): Promise<string> {
    const id = await this.runWorkflow(
      "TRIAGE_WORKFLOW",
      { log },
      { agentBinding: "ChatAgent" }
    );
    this.updateRun(id, (run) => run);
    return id;
  }

  /**
   * Approve a diagnosis, optionally with corrections. Called from the UI.
   * Returns a message for the card when the approval is refused.
   */
  @callable()
  async approveTriage(
    id: string,
    edits?: DiagnosisEdits
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    if (!(await isAllowed(this.env.WRITE_LIMITER, currentIp(), "approve"))) {
      return { ok: false, message: RATE_LIMIT_MESSAGE };
    }
    this.updateRun(id, (run) => ({ ...run, status: "saving" }));
    await this.approveWorkflow(id, {
      reason: "Approved in chat",
      metadata: edits ?? {}
    });
    return { ok: true };
  }

  /** Reject a diagnosis; nothing is saved. Called from the UI. */
  @callable()
  async rejectTriage(id: string, reason?: string) {
    this.updateRun(id, (run) => ({ ...run, status: "rejected" }));
    await this.rejectWorkflow(id, { reason: reason ?? "Rejected in chat" });
  }

  async onWorkflowProgress(_name: string, id: string, progress: unknown) {
    const p = progress as TriageProgress;
    this.updateRun(id, (run) => {
      const next: TriageRun = {
        ...run,
        stages: { ...run.stages, [p.stage]: p.status }
      };
      if (p.signature) {
        next.headline = p.signature.headline;
        next.exitCode = p.signature.exitCode;
        next.failingTests = p.signature.failingTests;
        next.keyLines = p.signature.keyLines;
      }
      if (p.matches) next.matches = p.matches;
      if (p.memorySource) next.memorySource = p.memorySource;
      if (p.diagnosis) next.diagnosis = p.diagnosis;
      if (p.stage === "approval" && p.status === "running") {
        next.status = "awaiting_approval";
      }
      if (p.stage === "save" && p.status === "running") next.status = "saving";
      return next;
    });
  }

  async onWorkflowComplete(_name: string, id: string, result?: unknown) {
    const r = result as TriageResult | undefined;
    this.updateRun(id, (run) => ({
      ...run,
      status: "saved",
      incidentId: r?.incidentId,
      diagnosis: r?.diagnosis ?? run.diagnosis
    }));
  }

  async onWorkflowError(_name: string, id: string, error: string) {
    this.updateRun(id, (run) =>
      run.status === "rejected"
        ? run
        : { ...run, status: "error", error: error.slice(0, 300) }
    );
  }

  // ---- Memory, called by the workflow over RPC ----------------------------

  /** Word-overlap search over this session's history (fallback for Vectorize) */
  keywordSearch(headline: string, limit = 3): MemoryMatch[] {
    const target = normalize(headline);
    const rows = this.sql<IncidentRow>`
      SELECT * FROM incident_history ORDER BY created_at DESC LIMIT 500`;
    return rows
      .map((row) => ({ row, score: similarity(target, row.normalized) }))
      .filter(({ score }) => score >= 0.2)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ row, score }) => ({
        id: row.id,
        score: Math.round(score * 100) / 100,
        headline: row.headline,
        category: row.category,
        rootCause: row.root_cause,
        fix: row.fix,
        source: row.source,
        createdAt: row.created_at
      }));
  }

  recordIncident(incident: {
    id: string;
    headline: string;
    category: string;
    rootCause: string;
    fix: string;
  }) {
    this.sql`INSERT OR REPLACE INTO incident_history
        (id, headline, normalized, category, root_cause, fix, source)
      VALUES (${incident.id}, ${incident.headline}, ${normalize(incident.headline)},
              ${incident.category}, ${incident.rootCause}, ${incident.fix}, 'user')`;
  }

  // ---- Chat --------------------------------------------------------------

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    // Limits are checked here, before the model runs, so a refused request
    // costs nothing and the user always sees why (src/limits.ts, D13)
    const ip = currentIp();
    const text = latestUserText(this.messages);
    if (text.length > MAX_LOG_CHARS) {
      return plainReply(LOG_TOO_LARGE_MESSAGE);
    }
    if (!(await isAllowed(this.env.CHAT_LIMITER, ip, "chat"))) {
      return plainReply(RATE_LIMIT_MESSAGE);
    }
    if (
      looksLikeLog(text) &&
      !(await isAllowed(this.env.WRITE_LIMITER, ip, "triage"))
    ) {
      return plainReply(RATE_LIMIT_MESSAGE);
    }

    const workersai = createWorkersAI({
      binding: withToolCallFix(this.env.AI)
    });

    const result = streamText({
      model: workersai(MODEL, { sessionAffinity: this.sessionAffinity }),
      system: SYSTEM_PROMPT,
      messages: pruneMessages({
        messages: await convertToModelMessages(compactForModel(this.messages)),
        toolCalls: "before-last-2-messages",
        reasoning: "before-last-message"
      }),
      tools: {
        ...this.mcp.getAITools(),

        triageLog: tool({
          description:
            "Start the triage workflow for the CI log in the user's latest message. Takes no input. Progress and the diagnosis appear in the triage card in the UI.",
          inputSchema: z.object({}),
          execute: async () => {
            const log = latestUserText(this.messages);
            if (!looksLikeLog(log)) {
              return {
                started: false,
                reason:
                  "The last message does not look like a CI log. Ask the user to paste the failing log."
              };
            }
            const triageId = await this.startTriage(log);
            return {
              started: true,
              triageId,
              headline: extractSignature(log).headline
            };
          }
        }),

        getLatestTriage: tool({
          description:
            "Get the most recent triage run: its status, the error found, memory matches and the diagnosis with evidence.",
          inputSchema: z.object({}),
          execute: async () => {
            const run = this.state.triages[0];
            if (!run)
              return { error: "No triage has been run in this chat yet." };
            const { stages: _stages, ...rest } = run;
            return rest;
          }
        }),

        searchPastIncidents: tool({
          description:
            "Search the team's shared memory of confirmed CI failures for ones similar to this error. Returns matches with their root cause and fix.",
          inputSchema: z.object({
            errorLine: z.string().describe("The error message to look up")
          }),
          execute: async ({ errorLine }) => {
            try {
              const matches = await searchMemory(this.env, errorLine);
              if (matches.length > 0) return { source: "vectorize", matches };
            } catch (error) {
              console.error("Vectorize search failed", error);
            }
            const matches = this.keywordSearch(errorLine);
            return matches.length > 0
              ? { source: "keyword", matches }
              : { matches: [], note: "No similar past incidents found." };
          }
        }),

        getFailureStats: tool({
          description:
            "Count this session's known incidents by category, to answer questions like 'what breaks our builds most often?'",
          inputSchema: z.object({}),
          execute: async () =>
            this.sql<{ category: string; count: number }>`
              SELECT category, COUNT(*) AS count FROM incident_history
              GROUP BY category ORDER BY count DESC`
        })
      },
      stopWhen: stepCountIs(6),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
