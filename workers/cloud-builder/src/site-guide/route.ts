import {
  SITE_GUIDE_AGENT_TYPE,
  SITE_GUIDE_COMPLETIONS_PATH,
  SITE_GUIDE_WARM_PATH,
  SITE_GUIDE_CONVERSATION_HEADER,
  SITE_GUIDE_LIMITS,
  SITE_GUIDE_MODEL,
  SITE_GUIDE_PAGE_HEADER,
  SITE_GUIDE_REFUSAL_MESSAGES,
  SITE_GUIDE_SUBJECT_PREFIX,
  SITE_GUIDE_TOOLS,
  isSiteGuideSubject,
  type SiteGuideRefusalBody,
  type SiteGuideRefusalCode,
} from "@stella/contracts/site-guide";
import {
  GATEWAY_AGENT_TYPE_HEADER,
  GATEWAY_REQUEST_ID_HEADER,
  gatewayRelayBaseUrl,
} from "@stella/contracts/gateway/api";
import { GATEWAY_CAPABILITY_ISSUERS } from "@stella/contracts/gateway/capability";
import {
  base64UrlEncode,
  deviceKeyHash,
  dpopSigningInput,
  GATEWAY_DPOP_ALG_HEADER,
  GATEWAY_DPOP_HEADER,
  GATEWAY_DPOP_KEY_HEADER,
  GATEWAY_DPOP_TS_HEADER,
} from "@stella/contracts/gateway/dpop";
import { signCapability } from "@stella/contracts/gateway/jwt";
import type { GatewayUsageBatchResult, GatewayUsageEvent } from "@stella/contracts/gateway/usage";
import { dollarsToMicroCents, STATIC_MANAGED_MODEL_PRICE_OVERRIDES } from "@stella/model-catalog/pricing";
import { BoundedBodyError, readBoundedRequestText } from "../bounded-body.js";
import { capabilitySigningKey } from "../capability-signer.js";
import { clientIp, rateKeyForIp } from "../http/client-ip.js";
import { ownerModeEnabled } from "../selfhost/owner-mode.js";
import { SITE_GUIDE_TOOL_DEFINITIONS, siteGuideSystemPrompt } from "./prompt.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const CAPABILITY_TTL_MS = 3 * 60 * 1000;
/** One request's most: its input (~12K tokens with the docs) and a full answer, with room to spare. */
const REQUEST_BUDGET_MICRO_CENTS = dollarsToMicroCents(0.03);
const DAILY_SPEND_MICRO_CENTS = dollarsToMicroCents(SITE_GUIDE_LIMITS.dailySpendUsd);
const GATEWAY_TIMEOUT_MS = 60_000;
/** The unsure judge: a short prompt and a one-word reply, after the model's reasoning (which counts here). */
const JUDGE_MAX_TOKENS = 1_024;
const JUDGE_BUDGET_MICRO_CENTS = dollarsToMicroCents(0.002);
const IP_KEEP_MS = 2 * DAY_MS;
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const TOOL_NAMES = new Set<string>(Object.values(SITE_GUIDE_TOOLS));
const PRICE = STATIC_MANAGED_MODEL_PRICE_OVERRIDES["meta/muse-ember"];

type ChatMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

const envValue = (env: Cloudflare.Env, name: string): string | undefined => {
  const value = (env as unknown as Record<string, unknown>)[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

/** The kill switch: `STELLA_SITE_GUIDE=off` (a var or secret). Self-hosted backends never offer it. */
export const siteGuideEnabled = (env: Cloudflare.Env): boolean => {
  const value = envValue(env, "STELLA_SITE_GUIDE")?.toLowerCase();
  return value !== "off" && value !== "0" && value !== "false" && !ownerModeEnabled(env) && Boolean(env.DB);
};

const json = (status: number, body: unknown, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });

const refuse = (status: number, code: SiteGuideRefusalCode): Response => {
  const body: SiteGuideRefusalBody = { error: { code, message: SITE_GUIDE_REFUSAL_MESSAGES[code] } };
  return json(status, body);
};

const keyedHash = async (env: Cloudflare.Env, value: string): Promise<string> => {
  const secret = envValue(env, "BETTER_AUTH_SECRET_V2") ?? envValue(env, "BETTER_AUTH_SECRET") ?? "stella-site-guide";
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return Array.from(new Uint8Array(mac).slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const textOf = (content: unknown): string | null => {
  if (typeof content === "string") return content;
  if (content === null || content === undefined) return "";
  if (!Array.isArray(content)) return null;
  let text = "";
  for (const part of content) {
    const record = part as Record<string, unknown> | null;
    if (!record || typeof record !== "object") return null;
    // Images and other parts are dropped: the guide reads text only.
    if (record.type === "text" && typeof record.text === "string") text += record.text;
  }
  return text;
};

/**
 * The browser's chat-completions body, reduced to what the guide accepts:
 * visitor text, Stella's earlier answers and calls of the guide's own tools,
 * and those tools' results. Its system prompt and tools are dropped; the
 * backend sends its own.
 */
const sanitizeMessages = (raw: unknown): ChatMessage[] | null => {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const messages: ChatMessage[] = [];
  const openCalls = new Set<string>();
  let chars = 0;
  for (const entry of raw) {
    const message = entry as Record<string, unknown> | null;
    if (!message || typeof message !== "object") return null;
    const role = message.role;
    if (role === "system" || role === "developer") continue;
    if (role === "user") {
      const text = textOf(message.content)?.trim();
      if (!text || text.length > SITE_GUIDE_LIMITS.messageChars) return null;
      chars += text.length;
      messages.push({ role: "user", content: text });
      continue;
    }
    if (role === "assistant") {
      const text = textOf(message.content);
      if (text === null) return null;
      const calls: ToolCall[] = [];
      if (message.tool_calls !== undefined) {
        if (!Array.isArray(message.tool_calls)) return null;
        for (const rawCall of message.tool_calls) {
          const call = rawCall as Record<string, unknown> | null;
          const fn = call?.function as Record<string, unknown> | undefined;
          if (
            typeof call?.id !== "string" ||
            !call.id ||
            call.id.length > 128 ||
            typeof fn?.name !== "string" ||
            !TOOL_NAMES.has(fn.name) ||
            typeof fn.arguments !== "string" ||
            fn.arguments.length > 1_000
          ) {
            return null;
          }
          openCalls.add(call.id);
          calls.push({ id: call.id, type: "function", function: { name: fn.name, arguments: fn.arguments } });
        }
      }
      chars += text.length;
      messages.push({ role: "assistant", content: text || (calls.length ? null : ""), ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    if (role === "tool") {
      const id = message.tool_call_id;
      const text = textOf(message.content);
      if (typeof id !== "string" || !openCalls.has(id) || text === null) return null;
      openCalls.delete(id);
      const clipped = text.slice(0, SITE_GUIDE_LIMITS.toolResultChars);
      chars += clipped.length;
      messages.push({ role: "tool", tool_call_id: id, content: clipped });
      continue;
    }
    return null;
  }
  const last = messages.at(-1);
  if (!last || last.role === "assistant") return null;
  if (messages.length > SITE_GUIDE_LIMITS.messages || chars > SITE_GUIDE_LIMITS.requestChars) return null;
  return messages;
};

/** The server's own device key for the gateway's request proofs, made once per isolate. */
let serverKey: Promise<{ key: CryptoKeyPair; raw: Uint8Array; hash: string }> | null = null;
const signingKey = () =>
  (serverKey ??= (async () => {
    const key = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
    const raw = new Uint8Array((await crypto.subtle.exportKey("raw", key.publicKey)) as ArrayBuffer);
    return { key, raw, hash: await deviceKeyHash(raw) };
  })().catch((error: unknown) => {
    serverKey = null;
    throw error;
  }));

const proofHeaders = async (args: { jti: string; pathname: string; requestId: string }): Promise<Record<string, string>> => {
  const { key, raw } = await signingKey();
  const timestamp = Date.now();
  const signature = await crypto.subtle.sign(
    { name: "Ed25519" },
    key.privateKey,
    new TextEncoder().encode(
      dpopSigningInput({ method: "POST", pathname: args.pathname, jti: args.jti, requestId: args.requestId, timestamp }),
    ),
  );
  return {
    [GATEWAY_DPOP_HEADER]: base64UrlEncode(new Uint8Array(signature)),
    [GATEWAY_DPOP_KEY_HEADER]: base64UrlEncode(raw),
    [GATEWAY_DPOP_TS_HEADER]: String(timestamp),
    [GATEWAY_DPOP_ALG_HEADER]: "ed25519",
  };
};

type Usage = { input: number; cached: number; output: number; costMicroCents: number };

const usageOf = (payload: Record<string, unknown> | null): Usage | null => {
  const usage = payload?.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return null;
  const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const input = num(usage.prompt_tokens);
  const output = num(usage.completion_tokens);
  const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
  const cached = num(details?.cached_tokens);
  const dollars = PRICE
    ? ((input - cached) * PRICE.inputPerMillionUsd + cached * (PRICE.cacheReadPerMillionUsd ?? 0) + output * PRICE.outputPerMillionUsd) /
      1_000_000
    : 0;
  return { input, cached, output, costMicroCents: Math.round(dollarsToMicroCents(dollars)) };
};

const answerOf = (payload: Record<string, unknown> | null): { text: string | null; calls: string | null } => {
  const choices = Array.isArray(payload?.choices) ? (payload.choices as Array<Record<string, unknown>>) : [];
  const message = choices[0]?.message as Record<string, unknown> | undefined;
  const text = typeof message?.content === "string" ? message.content : null;
  const calls = Array.isArray(message?.tool_calls)
    ? (message.tool_calls as Array<Record<string, unknown>>).map((call) => {
        const fn = call.function as Record<string, unknown> | undefined;
        return { name: fn?.name, arguments: fn?.arguments };
      })
    : [];
  return { text, calls: calls.length ? JSON.stringify(calls).slice(0, 4_000) : null };
};

/** One request to the model gateway as this conversation, under a capability good for that one request. */
const gatewayFetch = async (
  env: Cloudflare.Env,
  args: { conversationId: string; requestId: string; body: Record<string, unknown>; signal: AbortSignal; now: number },
): Promise<Response> => {
  const relay = `${gatewayRelayBaseUrl(env.MODEL_GATEWAY_URL)}/chat/completions`;
  const pathname = new URL(relay).pathname;
  const { hash } = await signingKey();
  const jti = `site-${args.requestId}`;
  const capability = await signCapability(
    {
      iss: GATEWAY_CAPABILITY_ISSUERS.cloudBuilder,
      sub: `${SITE_GUIDE_SUBJECT_PREFIX}${args.conversationId}`,
      jti,
      gen: "site",
      dpk: hash,
      kind: "session",
      ledgerScope: "owner-relay-v2",
      // Muse Ember is chosen by name, which the gateway allows on paid audiences only.
      audience: "plus",
      agentTypes: [SITE_GUIDE_AGENT_TYPE],
      budgetMicroCents: REQUEST_BUDGET_MICRO_CENTS,
      maxRequests: 1,
    },
    await capabilitySigningKey(env),
    { ttlMs: CAPABILITY_TTL_MS, now: args.now },
  );
  return await env.MODEL_GATEWAY!.fetch(relay, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${capability.token}`,
      [GATEWAY_AGENT_TYPE_HEADER]: SITE_GUIDE_AGENT_TYPE,
      [GATEWAY_REQUEST_ID_HEADER]: args.requestId,
      ...(await proofHeaders({ jti, pathname, requestId: args.requestId })),
    },
    body: JSON.stringify(args.body),
    signal: args.signal,
  });
};

const JUDGE_PROMPT = `You label answers from the help chat on stella.sh, where Stella (an AI assistant app) answers visitors' questions about herself from her docs. Reply with exactly one word: UNSURE or ANSWERED.

UNSURE: the answer doesn't settle what the visitor asked about Stella, because her docs don't say. It says or implies she isn't sure, doesn't know, can't confirm, that something isn't listed, mentioned or covered, or it points them elsewhere instead of answering.
ANSWERED: the answer settles it, including a clear yes or no about what Stella can do, a price, a plain "I can't do that", or politely declining an off-topic request.`;

/**
 * Whether the docs left a visitor's question unanswered, decided by a separate one-word call on the
 * question and the final answer, after the visitor has it: the research data on what the docs
 * miss doesn't depend on the answering model remembering a marker. Its cost is its own 'judge' row.
 */
const judgeAnswer = async (
  env: Cloudflare.Env,
  args: { conversationId: string; answerId: string; question: string; answer: string },
): Promise<void> => {
  const db = env.DB!;
  const requestId = crypto.randomUUID();
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO site_guide_requests (id, conversation_id, created_at, ip_hash, question, provider_cost_micro_cents, kind)
       VALUES (?1, ?2, ?3, NULL, NULL, ?4, 'judge')`,
    )
    .bind(requestId, args.conversationId, now, JUDGE_BUDGET_MICRO_CENTS)
    .run();
  let payload: Record<string, unknown> | null = null;
  let status = 0;
  try {
    const response = await gatewayFetch(env, {
      conversationId: args.conversationId,
      requestId,
      now,
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      body: {
        model: SITE_GUIDE_MODEL,
        messages: [
          { role: "system", content: JUDGE_PROMPT },
          {
            role: "user",
            content: `Visitor:\n${args.question.slice(0, 2_000)}\n\nStella:\n${args.answer.slice(0, 4_000)}`,
          },
        ],
        max_completion_tokens: JUDGE_MAX_TOKENS,
        reasoning_effort: "low",
        stream: false,
      },
    });
    status = response.status;
    payload = response.ok ? ((await response.json().catch(() => null)) as Record<string, unknown> | null) : null;
  } finally {
    const usage = usageOf(payload);
    const verdict = answerOf(payload).text?.trim().toUpperCase() ?? "";
    const unsure = verdict.startsWith("UNSURE") ? 1 : verdict.startsWith("ANSWERED") ? 0 : null;
    const marked = /\[\[unsure\]\]/iu.test(args.answer) ? 1 : 0;
    await db.batch([
      db
        .prepare(
          `UPDATE site_guide_requests SET answer = ?1, status = ?2, input_tokens = ?3, output_tokens = ?4,
             provider_cost_micro_cents = CASE WHEN cost_settled = 1 THEN provider_cost_micro_cents ELSE ?5 END
           WHERE id = ?6`,
        )
        .bind(verdict.slice(0, 40) || null, status, usage?.input ?? null, usage?.output ?? null, usage?.costMicroCents ?? (status > 0 ? 0 : JUDGE_BUDGET_MICRO_CENTS), requestId),
      // The answering model's own marker counts too; the judge's verdict decides otherwise.
      db.prepare("UPDATE site_guide_requests SET unsure = ?1 WHERE id = ?2").bind(marked || unsure, args.answerId),
    ]);
  }
};

const WINDOW_10_MIN_MS = 10 * 60 * 1000;
/** A warm request is the real prompt and tools with a one-word turn: the provider caches the prefix. */
const WARM_MESSAGES: ChatMessage[] = [{ role: "user", content: "Hi" }];
const WARM_MAX_TOKENS = 16;

/**
 * Claims one request in a single statement, so concurrent requests can't all
 * pass the limits before any of them is written: the row goes in only when the
 * network's and conversation's counts and the day's spend (with every request
 * still running held at its full budget) leave room for it.
 */
const claim = async (
  db: D1Database,
  args: {
    requestId: string;
    ipHash: string;
    conversationId: string;
    question: string | null;
    kind: "answer" | "warm";
    now: number;
  },
): Promise<boolean> => {
  const result = await db
    .prepare(
      `INSERT INTO site_guide_requests (id, conversation_id, created_at, ip_hash, question, provider_cost_micro_cents, kind)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?13
       WHERE (SELECT COUNT(*) FROM site_guide_requests WHERE ip_hash = ?4 AND created_at > ?7) < ?8
         AND (SELECT COUNT(*) FROM site_guide_requests WHERE ip_hash = ?4 AND created_at > ?9) < ?10
         AND (SELECT COUNT(*) FROM site_guide_requests WHERE conversation_id = ?2 AND kind <> 'judge') < ?11
         AND (SELECT COALESCE(SUM(provider_cost_micro_cents), 0) FROM site_guide_requests WHERE created_at > ?7) + ?6 <= ?12`,
    )
    .bind(
      args.requestId,
      args.conversationId,
      args.now,
      args.ipHash,
      args.question,
      REQUEST_BUDGET_MICRO_CENTS,
      args.now - DAY_MS,
      SITE_GUIDE_LIMITS.requestsPerNetworkPerDay,
      args.now - WINDOW_10_MIN_MS,
      SITE_GUIDE_LIMITS.requestsPerNetworkPer10Min,
      SITE_GUIDE_LIMITS.requestsPerConversation,
      DAILY_SPEND_MICRO_CENTS,
      args.kind,
    )
    .run();
  return (result.meta.changes ?? 0) > 0;
};

/** Which limit a refused claim hit, for the visitor's message. */
const refusalOf = async (
  db: D1Database,
  args: { ipHash: string; conversationId: string; now: number },
): Promise<SiteGuideRefusalCode> => {
  const [network, recent, conversation, spend] = await db.batch<{ n: number }>([
    db
      .prepare("SELECT COUNT(*) AS n FROM site_guide_requests WHERE ip_hash = ? AND created_at > ?")
      .bind(args.ipHash, args.now - DAY_MS),
    db
      .prepare("SELECT COUNT(*) AS n FROM site_guide_requests WHERE ip_hash = ? AND created_at > ?")
      .bind(args.ipHash, args.now - WINDOW_10_MIN_MS),
    db
      .prepare("SELECT COUNT(*) AS n FROM site_guide_requests WHERE conversation_id = ? AND kind <> 'judge'")
      .bind(args.conversationId),
    db
      .prepare("SELECT COALESCE(SUM(provider_cost_micro_cents), 0) AS n FROM site_guide_requests WHERE created_at > ?")
      .bind(args.now - DAY_MS),
  ]);
  if ((spend?.results[0]?.n ?? 0) + REQUEST_BUDGET_MICRO_CENTS > DAILY_SPEND_MICRO_CENTS) return "paused";
  if ((conversation?.results[0]?.n ?? 0) >= SITE_GUIDE_LIMITS.requestsPerConversation) return "conversation_limit";
  if ((network?.results[0]?.n ?? 0) >= SITE_GUIDE_LIMITS.requestsPerNetworkPerDay) return "rate_limited";
  if ((recent?.results[0]?.n ?? 0) >= SITE_GUIDE_LIMITS.requestsPerNetworkPer10Min) return "rate_limited";
  return "rate_limited";
};

/**
 * `POST /api/site-guide/v1/chat/completions`: one model request of a stella.sh
 * visitor's conversation with Stella. Answers like the gateway does (a
 * chat-completions JSON body), so the browser's pi-ai adapter reads it as any
 * other model's.
 */
export async function handleSiteGuideRoute(
  request: Request,
  env: Cloudflare.Env,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  if (pathname !== SITE_GUIDE_COMPLETIONS_PATH && pathname !== SITE_GUIDE_WARM_PATH) return null;
  if (request.method !== "POST") return json(405, { error: { code: "bad_request", message: "Method not allowed." } });
  if (!siteGuideEnabled(env) || !env.DB || !env.MODEL_GATEWAY) return refuse(503, "off");
  const warm = pathname === SITE_GUIDE_WARM_PATH;

  const conversationId = request.headers.get(SITE_GUIDE_CONVERSATION_HEADER)?.trim().toLowerCase() ?? "";
  if (!CONVERSATION_ID.test(conversationId)) return refuse(400, "bad_request");
  const page = (request.headers.get(SITE_GUIDE_PAGE_HEADER) ?? "").trim().slice(0, 200) || null;
  let turn: ChatMessage[] | null = WARM_MESSAGES;
  if (!warm) {
    let body: Record<string, unknown>;
    try {
      // Read no more than a full conversation can take; JSON escapes and UTF-8 leave room over the char cap.
      const text = await readBoundedRequestText(request, SITE_GUIDE_LIMITS.requestChars * 4, { requireBody: true });
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return refuse(400, "bad_request");
      body = parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof BoundedBodyError && error.reason === "too_large") return refuse(413, "bad_request");
      return refuse(400, "bad_request");
    }
    turn = sanitizeMessages(body.messages);
    if (!turn) return refuse(400, "bad_request");
  }
  const messages = turn;

  const db = env.DB;
  const now = Date.now();
  const ipHash = await keyedHash(env, `site-guide-ip:${rateKeyForIp(clientIp(request))}`);
  const requestId = crypto.randomUUID();
  const last = messages.at(-1)!;
  const question = !warm && last.role === "user" ? last.content : null;
  const kind = warm ? "warm" : "answer";
  if (!(await claim(db, { requestId, ipHash, conversationId, question, kind, now }))) {
    const code = await refusalOf(db, { ipHash, conversationId, now });
    console.log(JSON.stringify({ event: "site_guide_refused", code }));
    return refuse(429, code);
  }
  if (!warm) {
    await db
      .prepare(
        `INSERT INTO site_guide_conversations (id, started_at, last_at, page, requests) VALUES (?1, ?2, ?2, ?3, 1)
         ON CONFLICT(id) DO UPDATE SET last_at = ?2, requests = requests + 1`,
      )
      .bind(conversationId, now, page)
      .run();
  }

  const started = Date.now();
  let status = 0;
  let dispatched = false;
  let payload: Record<string, unknown> | null = null;
  try {
    const system = await siteGuideSystemPrompt(env, ctx ? (promise) => ctx.waitUntil(promise) : undefined);
    const upstream = {
      model: SITE_GUIDE_MODEL,
      messages: [{ role: "system", content: system }, ...messages],
      tools: SITE_GUIDE_TOOL_DEFINITIONS,
      tool_choice: "auto",
      max_completion_tokens: warm ? WARM_MAX_TOKENS : SITE_GUIDE_LIMITS.maxOutputTokens,
      reasoning_effort: "low",
      stream: false,
    };
    dispatched = true;
    const response = await gatewayFetch(env, {
      conversationId,
      requestId,
      now,
      body: upstream,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(GATEWAY_TIMEOUT_MS)]),
    });
    status = response.status;
    const text = await response.text();
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      payload = null;
    }
    if (!response.ok || !payload) {
      console.warn(
        JSON.stringify({ event: "site_guide_gateway_refused", status, body: text.slice(0, 500) }),
      );
      return refuse(502, "unavailable");
    }
    return warm ? new Response(null, { status: 204 }) : json(200, payload);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "site_guide_failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return refuse(503, "unavailable");
  } finally {
    const usage = usageOf(payload);
    const answer = answerOf(payload);
    // The reservation gives way to the estimate from usage; a request never sent or refused by the
    // gateway cost nothing. One sent but never answered keeps it until the gateway's usage settles it.
    const estimate = usage ? usage.costMicroCents : !dispatched || status > 0 ? 0 : null;
    const write = db
      .prepare(
        `UPDATE site_guide_requests SET answer = ?1, tool_calls = ?2, status = ?3, duration_ms = ?4, input_tokens = ?5,
           cached_tokens = ?6, output_tokens = ?7,
           provider_cost_micro_cents = CASE WHEN cost_settled = 1 OR ?8 IS NULL THEN provider_cost_micro_cents ELSE ?8 END
         WHERE id = ?9`,
      )
      .bind(
        answer.text?.slice(0, 8_000) ?? null,
        answer.calls,
        status,
        Date.now() - started,
        usage?.input ?? null,
        usage?.cached ?? null,
        usage?.output ?? null,
        estimate,
        requestId,
      )
      .run();
    await write.catch((error: unknown) =>
      console.error(
        JSON.stringify({
          event: "site_guide_log_failed",
          message: error instanceof Error ? error.message : String(error),
        }),
      ),
    );
    // A final answer (text, no tool call) to what the visitor last asked gets its unsure verdict.
    const asked = [...messages].reverse().find((message) => message.role === "user")?.content;
    if (!warm && ctx && answer.text?.trim() && !answer.calls && typeof asked === "string" && asked.trim()) {
      ctx.waitUntil(
        judgeAnswer(env, { conversationId, answerId: requestId, question: asked, answer: answer.text }).catch((error: unknown) =>
          console.warn(
            JSON.stringify({
              event: "site_guide_judge_failed",
              message: error instanceof Error ? error.message : String(error),
            }),
          ),
        ),
      );
    }
  }
}

/**
 * Usage the gateway reports for site-guide requests: it never reaches an
 * OwnerGate. The gateway's own provider cost replaces the estimate the request
 * wrote from its token counts.
 */
export const ingestSiteGuideUsage = async (
  env: Cloudflare.Env,
  events: readonly GatewayUsageEvent[],
): Promise<GatewayUsageBatchResult> => {
  const result: GatewayUsageBatchResult = { accepted: [], duplicate: [], rejected: [] };
  const db = env.DB;
  if (!db) throw new Error("The DB binding is missing.");
  for (const event of events) {
    if (!isSiteGuideSubject(event.ownerId)) {
      result.rejected.push({ requestId: event.requestId, reason: "not a site guide request" });
      continue;
    }
    const cost = event.providerCostMicroCents ?? event.usage.costMicroCents;
    if (typeof cost === "number" && Number.isFinite(cost)) {
      // Idempotent: a repeated delivery writes the same settled cost again.
      await db
        .prepare("UPDATE site_guide_requests SET provider_cost_micro_cents = ?, cost_settled = 1 WHERE id = ?")
        .bind(Math.max(0, Math.round(cost)), event.requestId)
        .run();
    }
    result.accepted.push(event.requestId);
  }
  return result;
};

/** Daily: rate-limit hashes go after two days; the questions stay as market research. */
export const pruneSiteGuide = async (env: Cloudflare.Env, now = Date.now()): Promise<void> => {
  if (!env.DB) return;
  await env.DB.prepare("UPDATE site_guide_requests SET ip_hash = NULL WHERE ip_hash IS NOT NULL AND created_at < ?")
    .bind(now - IP_KEEP_MS)
    .run();
};

/** `GET /api/admin/site-guide?days=7`: what visitors asked and what it cost. */
export const siteGuideReport = async (env: Cloudflare.Env, url: URL): Promise<Response> => {
  const db = env.DB;
  if (!db) throw new Error("The DB binding is missing.");
  const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days")) || 7));
  const since = Date.now() - days * DAY_MS;
  const [totals, questions] = await db.batch([
    db
      .prepare(
        `SELECT COUNT(DISTINCT CASE WHEN kind = 'answer' THEN conversation_id END) AS conversations,
           COUNT(CASE WHEN kind = 'answer' THEN 1 END) AS requests,
           COUNT(CASE WHEN kind = 'warm' THEN 1 END) AS warm_requests,
           COUNT(CASE WHEN kind = 'answer' AND unsure = 1 THEN 1 END) AS unsure_answers,
           COALESCE(SUM(provider_cost_micro_cents), 0) AS cost_micro_cents
         FROM site_guide_requests WHERE created_at > ?`,
      )
      .bind(since),
    db
      .prepare(
        `SELECT r.created_at, r.conversation_id, c.page, r.question,
           (SELECT answer FROM site_guide_requests a WHERE a.conversation_id = r.conversation_id AND a.created_at >= r.created_at
              AND a.kind = 'answer' AND a.answer IS NOT NULL AND a.tool_calls IS NULL ORDER BY a.created_at LIMIT 1) AS answer,
           (SELECT unsure FROM site_guide_requests a WHERE a.conversation_id = r.conversation_id AND a.created_at >= r.created_at
              AND a.kind = 'answer' AND a.answer IS NOT NULL AND a.tool_calls IS NULL ORDER BY a.created_at LIMIT 1) AS unsure
         FROM site_guide_requests r JOIN site_guide_conversations c ON c.id = r.conversation_id
         WHERE r.created_at > ? AND r.question IS NOT NULL ORDER BY r.created_at DESC LIMIT 500`,
      )
      .bind(since),
  ]);
  return json(200, { days, totals: totals?.results[0] ?? null, questions: questions?.results ?? [] });
};
