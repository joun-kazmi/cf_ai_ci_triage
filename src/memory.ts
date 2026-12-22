/**
 * Shared incident memory in Vectorize.
 *
 * Each incident is stored as one vector: the embedding of its error signature,
 * with the confirmed diagnosis in the vector's metadata. Because the details
 * live in the metadata, every session can read every incident, so memory is
 * shared across the team even though each chat has its own Durable Object.
 */
import type { MemoryMatch } from "./diagnose";
import type { FailureSignature } from "./triage";
import { SEED_INCIDENTS } from "./seed";

export const EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";

/**
 * Matches below this cosine score are treated as unrelated. In live testing,
 * the same failure scored 0.87 to 0.96 and an unrelated one scored 0.72.
 */
export const MIN_SCORE = 0.8;

export type IncidentMetadata = {
  headline: string;
  category: string;
  rootCause: string;
  fix: string;
  source: "seed" | "user";
  createdAt: string;
};

/**
 * The text that represents a failure for matching: the headline plus a few
 * key lines, with timestamps and ids already stripped by the parser.
 */
export function embeddingText(
  signature: Pick<FailureSignature, "headline" | "keyLines">
): string {
  const lines = [signature.headline, ...signature.keyLines]
    .map((l) => l.trim())
    .filter(Boolean);
  return [...new Set(lines)].slice(0, 6).join("\n").slice(0, 1500);
}

export function toMemoryMatch(match: {
  id: string;
  score: number;
  metadata?: Record<string, unknown> | null;
}): MemoryMatch | null {
  const m = match.metadata as Partial<IncidentMetadata> | undefined | null;
  if (!m?.headline || !m.rootCause || !m.fix) return null;
  return {
    id: match.id,
    score: Math.round(match.score * 100) / 100,
    headline: m.headline,
    category: m.category ?? "unknown",
    rootCause: m.rootCause,
    fix: m.fix,
    source: m.source ?? "user",
    createdAt: m.createdAt ?? ""
  };
}

export async function embed(ai: Ai, texts: string[]): Promise<number[][]> {
  const result = (await ai.run(EMBEDDING_MODEL, { text: texts })) as {
    data: number[][];
  };
  return result.data;
}

export async function searchMemory(
  env: Env,
  text: string,
  topK = 3
): Promise<MemoryMatch[]> {
  const [vector] = await embed(env.AI, [text]);
  const result = await env.VECTORIZE.query(vector, {
    topK,
    returnMetadata: "all"
  });
  return result.matches
    .filter((m) => m.score >= MIN_SCORE)
    .map(toMemoryMatch)
    .filter((m): m is MemoryMatch => m !== null);
}

export async function saveToMemory(
  env: Env,
  id: string,
  text: string,
  metadata: IncidentMetadata
): Promise<void> {
  const [vector] = await embed(env.AI, [text]);
  await env.VECTORIZE.upsert([{ id, values: vector, metadata }]);
}

/**
 * Load the sample incidents once. Uses fixed ids, so running it again only
 * overwrites the same vectors. Skips the work when the first seed exists.
 */
export async function ensureSeeded(env: Env): Promise<boolean> {
  const existing = await env.VECTORIZE.getByIds(["seed-1"]);
  if (existing.length > 0) return false;

  const vectors = await embed(
    env.AI,
    SEED_INCIDENTS.map((s) =>
      embeddingText({ headline: s.headline, keyLines: [] })
    )
  );
  await env.VECTORIZE.upsert(
    SEED_INCIDENTS.map((seed, i) => ({
      id: `seed-${i + 1}`,
      values: vectors[i],
      metadata: {
        headline: seed.headline,
        category: seed.category,
        rootCause: seed.rootCause,
        fix: seed.fix,
        source: "seed",
        createdAt: "2026-12-01T00:00:00.000Z"
      } satisfies IncidentMetadata
    }))
  );
  return true;
}
