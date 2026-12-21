/**
 * Workaround for doubled output when streaming Llama 3.3 on Workers AI through
 * workers-ai-provider 3.x.
 *
 * Each streamed chunk carries every piece twice: once in the OpenAI-style
 * `choices[0].delta` (`content`, `tool_calls`) and once in legacy top-level
 * fields (`response`, `tool_calls`). The provider reads both, so text arrives
 * doubled ("BasedBased on on") and tool arguments ("npmnpm ERR ERR!!") fail
 * JSON parsing. When the OpenAI-style delta is present, we drop the legacy copy.
 */

/** Rewrite one SSE line. Lines that are not JSON data are returned unchanged. */
export function stripLegacyFields(line: string): string {
  if (!line.startsWith("data: ")) return line;
  const payload = line.slice("data: ".length);
  if (payload.trim() === "[DONE]") return line;
  try {
    const chunk = JSON.parse(payload);
    const delta = chunk?.choices?.[0]?.delta;
    if (
      delta &&
      typeof delta === "object" &&
      ("response" in chunk || "tool_calls" in chunk)
    ) {
      delete chunk.response;
      delete chunk.tool_calls;
      return `data: ${JSON.stringify(chunk)}`;
    }
  } catch {
    // not JSON, leave it alone
  }
  return line;
}

export function dedupeToolCallStream(
  stream: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(bytes, controller) {
        buffer += decoder.decode(bytes, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          controller.enqueue(encoder.encode(`${stripLegacyFields(line)}\n`));
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer)
          controller.enqueue(encoder.encode(stripLegacyFields(buffer)));
      }
    })
  );
}

/** Wrap the AI binding so streamed responses go through dedupeToolCallStream */
export function withToolCallFix(ai: Ai): Ai {
  return new Proxy(ai, {
    get(target, prop, receiver) {
      if (prop !== "run") {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: Parameters<Ai["run"]>) => {
        const result = await (
          target.run as (...a: unknown[]) => Promise<unknown>
        )(...args);
        return result instanceof ReadableStream
          ? dedupeToolCallStream(result)
          : result;
      };
    }
  });
}
