import { createWorkersAI } from "workers-ai-provider";
import { callable, routeAgentRequest } from "agents";
import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import {
  convertToModelMessages,
  pruneMessages,
  stepCountIs,
  streamText,
  tool,
  type UIMessage
} from "ai";
import { z } from "zod";
import {
  CATEGORIES,
  compactLog,
  extractSignature,
  normalize,
  similarity
} from "./triage";
import { SEED_INCIDENTS } from "./seed";
import { withToolCallFix } from "./ai-stream-fix";

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

type IncidentRow = {
  id: number;
  headline: string;
  normalized: string;
  category: string;
  root_cause: string;
  fix: string;
  source: string;
  created_at: string;
};

const SYSTEM_PROMPT = `You are CI Triage, an assistant that helps software engineers understand why a CI/CD build failed and what to do next.

When the user pastes a CI log or describes a failure, follow these steps in order:
1. Call extractFailureSignature to get the key error lines from the latest message.
2. Call searchPastIncidents with the signature headline to check whether this failure has been seen before.
3. Give your diagnosis in this format:
   **Category:** one of ${CATEGORIES.join(", ")}
   **Confidence:** high, medium or low
   **Likely root cause:** one or two sentences, based on the log lines, not guesses
   **Suggested fix:** concrete steps
   **Seen before:** mention matching past incidents and their fixes, or say this looks new
4. Ask the user whether the diagnosis is right. When they confirm or correct it, call saveIncident with the final category, root cause and fix. The user must approve the save.

Rules:
- Quote the exact log lines that support your diagnosis.
- If the log does not contain enough information, say what is missing (for example the earlier part of the log) instead of guessing.
- If a past incident matches closely, lead with its fix.
- Exit code 137 almost always means the process was killed for memory, not a code bug.
- Keep answers short and practical. Engineers read this while a build is red.`;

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

export class ChatAgent extends AIChatAgent<Env> {
  maxPersistedMessages = 100;
  chatRecovery = true;
  waitForMcpConnections = true;

  onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      headline TEXT NOT NULL,
      normalized TEXT NOT NULL,
      category TEXT NOT NULL,
      root_cause TEXT NOT NULL,
      fix TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`;

    const [{ count }] = this.sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM incidents`;
    if (count === 0) {
      for (const seed of SEED_INCIDENTS) {
        this
          .sql`INSERT INTO incidents (headline, normalized, category, root_cause, fix, source)
          VALUES (${seed.headline}, ${normalize(seed.headline)}, ${seed.category},
                  ${seed.rootCause}, ${seed.fix}, 'seed')`;
      }
    }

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

  @callable()
  async addServer(name: string, url: string) {
    return await this.addMcpServer(name, url);
  }

  @callable()
  async removeServer(serverId: string) {
    await this.removeMcpServer(serverId);
  }

  /** Incident memory, newest first. Called from the UI. */
  @callable()
  async listIncidents(limit = 20) {
    return this.sql<IncidentRow>`
      SELECT * FROM incidents ORDER BY id DESC LIMIT ${limit}`;
  }

  findSimilar(headline: string, limit = 3) {
    const target = normalize(headline);
    const rows = this.sql<IncidentRow>`
      SELECT * FROM incidents ORDER BY id DESC LIMIT 500`;
    return rows
      .map((row) => ({ row, score: similarity(target, row.normalized) }))
      .filter(({ score }) => score >= 0.2)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ row, score }) => ({
        id: row.id,
        similarity: Math.round(score * 100) / 100,
        headline: row.headline,
        category: row.category,
        rootCause: row.root_cause,
        fix: row.fix,
        seenAt: row.created_at
      }));
  }

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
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

        extractFailureSignature: tool({
          description:
            "Extract the key error lines, failing tests, exit code and category hints from the CI log in the user's latest message. Takes no input.",
          inputSchema: z.object({}),
          execute: async () => {
            const log = latestUserText(this.messages);
            if (!log.trim()) {
              return { error: "No log found in the last message" };
            }
            const { normalized: _normalized, ...signature } =
              extractSignature(log);
            return signature;
          }
        }),

        searchPastIncidents: tool({
          description:
            "Search the team's memory of past CI failures for ones similar to this error line. Returns matches with their confirmed root cause and fix.",
          inputSchema: z.object({
            errorLine: z
              .string()
              .describe("The main error line, usually the signature headline")
          }),
          execute: async ({ errorLine }) => {
            const matches = this.findSimilar(errorLine);
            return matches.length > 0
              ? { matches }
              : { matches: [], note: "No similar past incidents found." };
          }
        }),

        saveIncident: tool({
          description:
            "Save a confirmed diagnosis to the team's incident memory so future failures can be matched to it. Only call after the user confirms the diagnosis.",
          inputSchema: z.object({
            headline: z.string().describe("The main error line from the log"),
            category: z.enum(CATEGORIES),
            rootCause: z.string(),
            fix: z.string()
          }),
          needsApproval: true,
          execute: async ({ headline, category, rootCause, fix }) => {
            const [row] = this.sql<{ id: number }>`
              INSERT INTO incidents (headline, normalized, category, root_cause, fix, source)
              VALUES (${headline}, ${normalize(headline)}, ${category}, ${rootCause}, ${fix}, 'user')
              RETURNING id`;
            return { saved: true, id: row.id };
          }
        }),

        getFailureStats: tool({
          description:
            "Count past incidents by category, to answer questions like 'what breaks our builds most often?'",
          inputSchema: z.object({}),
          execute: async () =>
            this.sql<{ category: string; count: number }>`
              SELECT category, COUNT(*) AS count FROM incidents
              GROUP BY category ORDER BY count DESC`
        })
      },
      stopWhen: stepCountIs(8),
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
