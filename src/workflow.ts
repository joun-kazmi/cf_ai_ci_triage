/**
 * TriageWorkflow: the triage pipeline as durable Cloudflare Workflow steps.
 *
 *   extract → search memory → diagnose → wait for approval → save
 *
 * Each step.do() result is stored by Workflows, so a retry or restart resumes
 * after the last finished step instead of starting again. Waiting for a
 * person's approval can take days without holding a connection open.
 * Progress is reported to the ChatAgent, which puts it in its state so the
 * UI updates live.
 */
import {
  AgentWorkflow,
  type AgentWorkflowEvent,
  type AgentWorkflowStep
} from "agents/workflows";
import type { ChatAgent } from "./server";
import { compactLog, extractSignature, type FailureSignature } from "./triage";
import {
  applyEdits,
  diagnose,
  type Diagnosis,
  type DiagnosisEdits,
  type MemoryMatch
} from "./diagnose";
import { embeddingText, saveToMemory, searchMemory } from "./memory";

export type TriageParams = { log: string };

export type TriageStage =
  | "extract"
  | "search"
  | "diagnose"
  | "approval"
  | "save";

export type TriageProgress = {
  stage: TriageStage;
  status: "running" | "complete";
  signature?: FailureSignature;
  matches?: MemoryMatch[];
  memorySource?: "vectorize" | "keyword";
  diagnosis?: Diagnosis;
};

export type TriageResult = {
  incidentId: string;
  diagnosis: Diagnosis;
};

export class TriageWorkflow extends AgentWorkflow<
  ChatAgent,
  TriageParams,
  TriageProgress,
  Env
> {
  async run(event: AgentWorkflowEvent<TriageParams>, step: AgentWorkflowStep) {
    const { log } = event.payload;

    // 1. Extract the failure signature (pure code, no model)
    await this.reportProgress({ stage: "extract", status: "running" });
    const signature = await step.do("extract signature", async () =>
      extractSignature(log)
    );
    await this.reportProgress({
      stage: "extract",
      status: "complete",
      signature
    });

    // 2. Search shared memory. Vectorize first; if it fails or finds nothing,
    //    fall back to word-overlap search in this session's SQLite.
    await this.reportProgress({ stage: "search", status: "running" });
    const memory = await step.do(
      "search memory",
      { retries: { limit: 3, delay: "2 seconds", backoff: "exponential" } },
      async () => {
        try {
          const matches = await searchMemory(
            this.env,
            embeddingText(signature)
          );
          if (matches.length > 0) {
            return { matches, source: "vectorize" as const };
          }
        } catch (error) {
          console.error("Vectorize search failed, using keyword search", error);
        }
        const matches = await this.agent.keywordSearch(signature.headline);
        return { matches, source: "keyword" as const };
      }
    );
    await this.reportProgress({
      stage: "search",
      status: "complete",
      matches: memory.matches,
      memorySource: memory.source
    });

    // 3. Diagnose with Llama 3.3 in one JSON-mode call
    await this.reportProgress({ stage: "diagnose", status: "running" });
    const diagnosis = await step.do(
      "diagnose",
      {
        retries: { limit: 2, delay: "5 seconds", backoff: "exponential" },
        timeout: "2 minutes"
      },
      async () =>
        diagnose(this.env.AI, signature, memory.matches, compactLog(log, 8000))
    );
    await this.reportProgress({
      stage: "diagnose",
      status: "complete",
      diagnosis
    });

    // 4. Wait for a person to approve (optionally with corrections) or reject.
    //    Rejection throws WorkflowRejectedError and ends the run.
    await this.reportProgress({ stage: "approval", status: "running" });
    const edits = await this.waitForApproval<DiagnosisEdits>(step, {
      timeout: "7 days"
    });
    const confirmed = applyEdits(diagnosis, edits);
    await this.reportProgress({
      stage: "approval",
      status: "complete",
      diagnosis: confirmed
    });

    // 5. Save to shared memory (Vectorize) and to this session's history
    await this.reportProgress({ stage: "save", status: "running" });
    // The id comes from the workflow instance, not a random value, so if
    // this step is retried after the write succeeded it overwrites the same
    // vector instead of saving a second copy
    const incidentId = await step.do("save to memory", async () => {
      const id = this.workflowId;
      const createdAt = new Date().toISOString();
      await saveToMemory(this.env, id, embeddingText(signature), {
        headline: signature.headline,
        category: confirmed.category,
        rootCause: confirmed.rootCause,
        fix: confirmed.fix,
        source: "user",
        createdAt
      });
      await this.agent.recordIncident({
        id,
        headline: signature.headline,
        category: confirmed.category,
        rootCause: confirmed.rootCause,
        fix: confirmed.fix
      });
      return id;
    });
    await this.reportProgress({ stage: "save", status: "complete" });

    const result: TriageResult = { incidentId, diagnosis: confirmed };
    await step.reportComplete(result);
    return result;
  }
}
