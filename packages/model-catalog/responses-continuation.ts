const normalizeIdPart = (part: string): string => {
  const sanitized = part.replace(/[^a-zA-Z0-9_-]/gu, "_");
  const clamped = sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
  return clamped.replace(/_+$/u, "");
};

/**
 * Matches pi-ai's `normalizeToolCallId` when the provider ("stella") is not in
 * `OPENAI_TOOL_CALL_PROVIDERS`: `${callId}|${itemId}` is sanitized as a single
 * identifier part (max 64 chars, trailing underscores trimmed).
 */
export const normalizeStellaResponsesCallId = (
  callId: string,
  itemId?: string,
): string => {
  const combined = itemId ? `${callId}|${itemId}` : callId;
  return normalizeIdPart(combined);
};

const shortHash = (value: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const canonicalizeJsonArgs = (rawArgs: string): string => {
  try {
    return JSON.stringify(JSON.parse(rawArgs));
  } catch {
    return rawArgs;
  }
};

/**
 * Converts completed Responses `output` items into canonical replay `input` items
 * matching pi-ai's `convertResponsesMessages` for the `"stella"` provider.
 */
export const responseOutputToReplayItems = (
  output: readonly unknown[],
): Record<string, unknown>[] => {
  const replay: Record<string, unknown>[] = [];
  let textBlockIndex = 0;

  for (const raw of output) {
    if (!isRecord(raw)) continue;
    const type = raw.type;

    if (type === "reasoning") {
      if (typeof raw.encrypted_content === "string" && raw.encrypted_content.length > 0) {
        replay.push({
          ...raw,
          summary: Array.isArray(raw.summary) ? raw.summary : [],
        });
      }
      continue;
    }

    if (type === "message") {
      const content = Array.isArray(raw.content) ? raw.content : [];
      const textParts: string[] = [];
      for (const part of content) {
        if (!isRecord(part)) continue;
        if (part.type === "output_text" && typeof part.text === "string") {
          textParts.push(part.text);
        } else if (part.type === "refusal" && typeof part.refusal === "string") {
          textParts.push(part.refusal);
        }
      }
      const text = textParts.join("");
      const fallbackId = textBlockIndex === 0 ? "msg_pi_0" : `msg_pi_0_${textBlockIndex}`;
      textBlockIndex += 1;
      let msgId = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : fallbackId;
      if (msgId.length > 64) {
        msgId = `msg_${shortHash(msgId)}`;
      }
      const phase =
        raw.phase === "commentary" || raw.phase === "final_answer"
          ? raw.phase
          : undefined;
      replay.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
        status: "completed",
        id: msgId,
        ...(phase !== undefined ? { phase } : {}),
      });
      continue;
    }

    if (type === "function_call") {
      const callId = typeof raw.call_id === "string" ? raw.call_id : "";
      const itemId = typeof raw.id === "string" && raw.id.startsWith("fc_") ? raw.id : undefined;
      const name = typeof raw.name === "string" ? raw.name : "";
      const rawArgs = typeof raw.arguments === "string" ? raw.arguments : "{}";
      replay.push({
        type: "function_call",
        ...(itemId !== undefined ? { id: itemId } : {}),
        call_id: callId,
        name,
        status: "completed",
        arguments: canonicalizeJsonArgs(rawArgs),
      });
      continue;
    }
  }

  return replay;
};

/**
 * Filters a Responses `input` array for upstream safety:
 * - Always drops bare `type === "reasoning"` items lacking non-empty `encrypted_content`.
 * - When `keepEncryptedReasoning === false`, drops ALL `type === "reasoning"` items so
 *   cross-host/cross-model fallbacks (Vertex 1.1, OpenRouter, etc.) never receive
 *   foreign encrypted reasoning payloads.
 */
export const sanitizeResponsesInputForUpstream = (
  input: unknown,
  options: { keepEncryptedReasoning: boolean },
): unknown => {
  if (!Array.isArray(input)) return input;
  const out: unknown[] = [];
  for (const item of input) {
    if (!isRecord(item)) {
      out.push(item);
      continue;
    }
    if (item.type === "reasoning") {
      if (
        options.keepEncryptedReasoning &&
        typeof item.encrypted_content === "string" &&
        item.encrypted_content.length > 0
      ) {
        out.push(item);
      }
      continue;
    }
    if (!options.keepEncryptedReasoning) {
      // Meta stamps commentary `message` items with `rs_*` ids and `phase: "commentary"`,
      // which OpenAI/OpenRouter schema validators reject (`expected msg_*`). Strip foreign
      // item ids, status, and phase when failing over across providers or models.
      if (item.type === "message" || item.role === "assistant") {
        const { id: _id, status: _status, phase: _phase, ...rest } = item;
        out.push(rest);
        continue;
      }
      if (item.type === "function_call") {
        const { id: _id, status: _status, ...rest } = item;
        out.push(rest);
        continue;
      }
    }
    out.push(item);
  }
  return out;
};