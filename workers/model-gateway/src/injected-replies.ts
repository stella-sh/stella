import type { GatewayProtocol } from "@stella/contracts/gateway/api";

/**
 * Replies a dev test account can stand in for a host (x-stella-test-upstreams, `fail=<host or model>:<kind>`), so
 * content blocks and what must not be taken for one are tested without sending a provider anything.
 */
type Json = Record<string, unknown>;
type Outcome = { text?: string; refusal?: string; filtered?: boolean; usage?: boolean };

const REPLIES: Record<string, Outcome> = {
  /** The provider's filter ended the reply. */
  filter: { filtered: true, refusal: "Injected." },
  /** Not blocks: an empty reply with and without usage, a normal one without usage, a model that declines in words. */
  empty: {},
  nothing: { usage: true },
  nousage: { text: "Injected answer." },
  polite: { refusal: "Injected: I can't help with that.", usage: true },
};

const NOTE = "injected by x-stella-test-upstreams";
const ERRORS: Record<string, (provider: string) => { status: number; error: Json }> = {
  /** Blocks: each host's documented error, OpenRouter's two others, and one inside a started stream. */
  policy: (provider) =>
    provider === "openrouter"
      ? { status: 403, error: { code: 403, message: `Blocked (${NOTE}).`, metadata: { error_type: "content_policy_violation" } } }
      : { status: 400, error: { code: "content_policy_violation", type: "invalid_request_error", param: "prompt", message: `Blocked (${NOTE}).` } },
  declined: () => ({ status: 403, error: { code: 403, message: `Declined (${NOTE}).`, metadata: { error_type: "refusal" } } }),
  moderated: () => ({ status: 403, error: { code: 403, message: `Flagged (${NOTE}).`, metadata: { reasons: ["injected"], flagged_input: "injected" } } }),
  streampolicy: () => ({ status: 200, error: { code: "content_policy_violation", message: `Blocked (${NOTE}).` } }),
  /** Not blocks: OpenRouter's firewall, a picture it can't fetch, reasoning it can't read. */
  firewall: () => ({ status: 403, error: { code: 403, message: `Access denied by security policy (${NOTE}).` } }),
  badpicture: () => ({ status: 400, error: { code: "invalid_image_url", message: `Failed to download image (${NOTE}).` } }),
  badreasoning: () => ({ status: 400, error: { code: "invalid_encrypted_content", message: `Invalid encrypted reasoning (${NOTE}).` } }),
};

const KINDS = [...Object.keys(REPLIES), ...Object.keys(ERRORS)];
const FIRST_CODE = -100;
export const INJECTED_REPLY_KINDS: Record<string, number> = Object.fromEntries(KINDS.map((kind, index) => [kind, FIRST_CODE - index]));

const responsesFrame = (model: string, outcome: Outcome): Json => {
  const content = [
    ...(outcome.text ? [{ type: "output_text", text: outcome.text, annotations: [] }] : []),
    ...(outcome.refusal ? [{ type: "refusal", refusal: outcome.refusal }] : []),
  ];
  const status = outcome.filtered ? "incomplete" : "completed";
  return {
    type: `response.${status}`,
    response: {
      id: "gen-injected",
      object: "response",
      model,
      status,
      incomplete_details: outcome.filtered ? { reason: "content_filter" } : null,
      output: content.length > 0 ? [{ type: "message", role: "assistant", status: "completed", content }] : [],
      usage: outcome.usage ? { input_tokens: 1000, output_tokens: 5, total_tokens: 1005 } : null,
    },
  };
};

const chatFrame = (model: string, outcome: Outcome): Json => ({
  id: "gen-injected",
  object: "chat.completion.chunk",
  model,
  choices: [
    {
      index: 0,
      delta: { role: "assistant", content: outcome.text ?? "", ...(outcome.refusal ? { refusal: outcome.refusal } : {}) },
      finish_reason: outcome.filtered ? "content_filter" : "stop",
    },
  ],
  ...(outcome.usage ? { usage: { prompt_tokens: 1000, completion_tokens: 5, total_tokens: 1005 } } : {}),
});

/** The reply for an injected code, as `provider` would send it over `protocol`; null for any other code. */
export const injectedReply = (
  code: number,
  { provider, protocol, model }: { provider: string; protocol: GatewayProtocol; model: string },
): Response | null => {
  const kind = KINDS[FIRST_CODE - code];
  if (kind === undefined) return null;
  const stream = (...frames: Json[]): Response =>
    new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}${protocol === "openai-responses" ? "" : "data: [DONE]\n\n"}`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  const outcome = REPLIES[kind];
  if (outcome) return stream(protocol === "openai-responses" ? responsesFrame(model, outcome) : chatFrame(model, outcome));
  const { status, error } = ERRORS[kind]!(provider);
  if (status !== 200) return new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });
  return stream(
    protocol === "openai-responses"
      ? { type: "response.failed", response: { id: "gen-injected", status: "failed", error } }
      : { id: "gen-injected", object: "chat.completion.chunk", error, choices: [] },
  );
};