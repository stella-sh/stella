"use client";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { cleanAskText } from "@stella/contracts/install-source";
import type { Api, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type { Conversation, ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import { IndexedDbStorage } from "@earendil-works/pi-durable/storage/indexeddb";
import { obj, str } from "@earendil-works/pi-schema";
import { chatCompletionToSse } from "@stella/agent/provider/relay-sse";
import {
  SITE_GUIDE_BASE_PATH,
  SITE_GUIDE_COMPLETIONS_PATH,
  SITE_GUIDE_WARM_PATH,
  SITE_GUIDE_CONVERSATION_HEADER,
  SITE_GUIDE_LIMITS,
  SITE_GUIDE_PAGE_HEADER,
  SITE_GUIDE_REFUSAL_MESSAGES,
  SITE_GUIDE_TOOLS,
  type SiteGuideRefusalCode,
} from "@stella/contracts/site-guide";
import { readPage, searchSite, warmSiteSearch } from "./site-search";

const DATABASE = "ask-stella";
const CONVERSATION_KEY = "ask-stella:conversation";
const LOCK = "ask-stella:storage";
const context = BACKGROUND_CONTEXT;

export type AskItem =
  | { kind: "user"; id: string; text: string }
  | { kind: "assistant"; id: string; text: string; ask?: string; unsure?: boolean }
  | { kind: "error"; id: string; text: string };

export type AskState = {
  items: AskItem[];
  busy: boolean;
  activity: "thinking" | "reading";
  tool?: { name: string; id: string };
};

const ASK_LINE = /^\s*\[\[ask:\s*(.+?)\s*\]\]\s*$/imu;
const UNSURE_LINE = /^\s*\[\[unsure\]\]\s*$/imu;

export const parseAnswer = (text: string): { text: string; ask?: string; unsure?: boolean } => {
  const ask = cleanAskText(text.match(ASK_LINE)?.[1]?.slice(0, 200));
  const unsure = UNSURE_LINE.test(text);
  const clean = text.replace(ASK_LINE, "").replace(UNSURE_LINE, "").replace(/\[\[[^\]]*\]\]/gu, "").trim();
  return { text: clean, ...(ask ? { ask } : {}), ...(unsure ? { unsure: true } : {}) };
};

let activeConversationId = "";
const conversationIdFor = (storage: MemoryStorage | IndexedDbStorage): string =>
  storage instanceof IndexedDbStorage ? storedConversationId() : crypto.randomUUID();

const storedConversationId = (): string => {
  try {
    const existing = localStorage.getItem(CONVERSATION_KEY);
    if (existing && /^[0-9a-f-]{36}$/u.test(existing)) return existing;
    const fresh = crypto.randomUUID();
    localStorage.setItem(CONVERSATION_KEY, fresh);
    return fresh;
  } catch {
    return crypto.randomUUID();
  }
};

const failureText = (message: string | undefined): string => {
  const raw = message ?? "";
  const code = /"code"\s*:\s*"([a-z_]+)"/u.exec(raw)?.[1];
  if (code && Object.hasOwn(SITE_GUIDE_REFUSAL_MESSAGES, code)) return SITE_GUIDE_REFUSAL_MESSAGES[code as SiteGuideRefusalCode];
  const json = raw.slice(raw.indexOf("{"));
  try {
    const parsed = JSON.parse(json) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string") return parsed.error.message;
  } catch {
    // Not the backend's JSON.
  }
  for (const text of Object.values(SITE_GUIDE_REFUSAL_MESSAGES)) if (raw.includes(text)) return text;
  return SITE_GUIDE_REFUSAL_MESSAGES.unavailable;
};

const textOf = (entry: EntryRecord): string => {
  const message = entry.model?.[0] as { content?: unknown } | undefined;
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: { type?: string; text?: string }) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .join("");
};

const itemsOf = (entries: readonly EntryRecord[]): AskItem[] => {
  const items: AskItem[] = [];
  for (const entry of entries) {
    const message = entry.model?.[0] as { role?: string; stopReason?: string; errorMessage?: string; content?: unknown } | undefined;
    if (entry.kind === "pi.user" && message?.role === "user") {
      items.push({ kind: "user", id: String(entry.id), text: textOf(entry) });
    } else if (entry.kind === "pi.assistant" && message?.role === "assistant") {
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        if (message.stopReason === "error") items.push({ kind: "error", id: String(entry.id), text: failureText(message.errorMessage) });
        continue;
      }
      while (items.at(-1)?.kind === "error") items.pop();
      const parsed = parseAnswer(textOf(entry));
      const calls = Array.isArray(message.content) && message.content.some((part: { type?: string }) => part.type === "toolCall");
      if (!parsed.text || calls) continue;
      items.push({ kind: "assistant", id: String(entry.id), ...parsed });
    }
  }
  return items;
};

type LiveToolSlot = { callId?: string; name?: string; status?: string };

const toolsOf = (view: ConversationView): LiveToolSlot[] => {
  const live = view.docs["pi.live"] as { tools?: LiveToolSlot[] } | undefined;
  return Array.isArray(live?.tools) ? live.tools : [];
};

const activityOf = (view: ConversationView): AskState["activity"] => (toolsOf(view).length > 0 ? "reading" : "thinking");

/**
 * The site's tools run here in the page and finish in a few milliseconds, inside one of the watch's batches,
 * so the view rarely shows them. Each call reports itself as it starts instead, and stays the turn's activity
 * until the turn ends: what Stella last did ("Looking it up", "Reading") is what she's working from.
 */
let toolCalls = 0;
let onToolStart: (tool: NonNullable<AskState["tool"]>) => void = () => {};
const reportTool = (name: string) => onToolStart({ name, id: `${name}-${++toolCalls}` });

const busyOf = (view: ConversationView): boolean => {
  const live = view.docs["pi.live"] as { run?: unknown } | undefined;
  const inbox = view.docs["pi.inbox"] as { queue?: unknown[]; items?: unknown[] } | undefined;
  return Boolean(live?.run) || Boolean(inbox?.queue?.length ?? inbox?.items?.length);
};

const search = defineTool({
  name: SITE_GUIDE_TOOLS.search,
  description: "Search stella.sh for pages about a topic.",
  parameters: obj({ query: str() }),
  replay: "safe",
  execute: async (args) => {
    reportTool(SITE_GUIDE_TOOLS.search);
    return { output: [{ type: "text", text: await searchSite(args.query) }] };
  },
});

const read = defineTool({
  name: SITE_GUIDE_TOOLS.read,
  description: "Read one stella.sh page as text.",
  parameters: obj({ url: str() }),
  replay: "safe",
  execute: async (args) => {
    reportTool(SITE_GUIDE_TOOLS.read);
    return { output: [{ type: "text", text: await readPage(args.url) }] };
  },
});

const SiteTools = defineExtension({ name: "ask-stella", tools: [search, read] });

const PROVIDER = "stella-site";
const MODEL_ID = "stella";
const MODEL = { provider: PROVIDER, modelId: MODEL_ID } as const;

const siteProvider = (backendUrl: string) => {
  const send = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    const streamed = body.stream === true;
    delete body.stream;
    delete body.stream_options;
    const response = await fetch(`${backendUrl}${SITE_GUIDE_COMPLETIONS_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SITE_GUIDE_CONVERSATION_HEADER]: activeConversationId,
        [SITE_GUIDE_PAGE_HEADER]: location.pathname.slice(0, 200),
      },
      body: JSON.stringify(body),
      signal: request.signal,
      credentials: "omit",
    });
    if (!streamed || !response.ok) return response;
    return new Response(chatCompletionToSse(await response.json()), {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
  };
  const streams = openAICompletionsApi();
  const unwindowed = <T extends { contextWindow: number }>(model: T): T => ({ ...model, contextWindow: 0 });
  const api: ProviderStreams = {
    stream: (model, context, options) => streams.stream(unwindowed(model), context, { ...options, fetch: send as typeof fetch }),
    streamSimple: (model, context, options) =>
      streams.streamSimple(unwindowed(model), context, { ...options, fetch: send as typeof fetch }),
  };
  const model = {
    id: MODEL_ID,
    name: "Stella",
    api: "openai-completions",
    provider: PROVIDER,
    baseUrl: `${backendUrl}${SITE_GUIDE_BASE_PATH}`,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: SITE_GUIDE_LIMITS.maxOutputTokens,
  } as Model<Api>;
  return createProvider({
    id: PROVIDER,
    name: "Stella",
    baseUrl: model.baseUrl,
    auth: { apiKey: { name: "Site guide", resolve: async () => ({ auth: { apiKey: "site-guide" }, source: "stella.sh" }) } },
    models: [model],
    api: { "openai-completions": api },
  });
};

export type AskEngine = {
  subscribe(listener: (state: AskState) => void): () => void;
  send(text: string): Promise<"placed" | "withdrawn">;
  reset(): Promise<void>;
};

const openStorage = async (): Promise<{ storage: MemoryStorage | IndexedDbStorage; release: () => void }> => {
  if (typeof indexedDB === "undefined" || !navigator.locks) return { storage: new MemoryStorage(), release: () => {} };
  let release = () => {};
  const held = await new Promise<boolean>((resolve) => {
    void navigator.locks.request(LOCK, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(false);
        return;
      }
      resolve(true);
      return new Promise<void>((done) => {
        release = done;
      });
    });
  });
  if (!held) return { storage: new MemoryStorage(), release };
  try {
    return { storage: await IndexedDbStorage.open(DATABASE), release };
  } catch {
    release();
    return { storage: new MemoryStorage(), release: () => {} };
  }
};

const WARMED_KEY = "ask-stella:warmed-at";
const WARM_EVERY_MS = 4 * 60 * 1000;

const warmUp = (backendUrl: string) => {
  warmSiteSearch();
  try {
    const last = Number(sessionStorage.getItem(WARMED_KEY) ?? 0);
    if (Date.now() - last < WARM_EVERY_MS) return;
    sessionStorage.setItem(WARMED_KEY, String(Date.now()));
  } catch {
    // Storage blocked: warm anyway.
  }
  void fetch(`${backendUrl}${SITE_GUIDE_WARM_PATH}`, {
    method: "POST",
    headers: {
      [SITE_GUIDE_CONVERSATION_HEADER]: activeConversationId,
      [SITE_GUIDE_PAGE_HEADER]: location.pathname.slice(0, 200),
    },
    credentials: "omit",
    keepalive: true,
  }).catch(() => undefined);
};

export async function openAskEngine(backendUrl: string): Promise<AskEngine> {
  const models = createModels();
  models.setProvider(siteProvider(backendUrl));
  const registry = createRegistry();
  registry.install(SiteTools);
  const settings = {
    extensions: [SiteTools],
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 800 },
    afterFailedRun: "withdraw" as const,
  };

  let opened = await openStorage();
  activeConversationId = conversationIdFor(opened.storage);
  warmUp(backendUrl);
  let harness = await Harness.open(opened.storage, { models, registry, settings, identity: { attribution: null } }, context);
  let root: Conversation = await harness.root(context, { agent: { model: MODEL, maxTurns: 6 } });
  let state: AskState = { items: [], busy: false, activity: "thinking" };
  const listeners = new Set<(state: AskState) => void>();
  const publish = (next: AskState) => {
    state = next;
    for (const listener of listeners) listener(state);
  };
  let stopWatch: (() => Promise<unknown>) | null = null;
  let turnTool: AskState["tool"];
  let lastItemCount = 0;
  onToolStart = (tool) => {
    turnTool = tool;
    publish({ ...state, tool });
  };

  const watch = async () => {
    const handle = await root.watch(context, { min: 200, max: 400 });
    const apply = (view: ConversationView) => {
      const busy = busyOf(view);
      const items = itemsOf(view.entries);
      if (!busy || (items.at(-1)?.kind === "user" && items.length !== lastItemCount)) turnTool = undefined;
      lastItemCount = items.length;
      publish({ items, busy, activity: activityOf(view), ...(turnTool ? { tool: turnTool } : {}) });
    }
    apply(handle.value);
    handle.start(async (call) => {
      if (call.kind === "value") apply(call.value);
    });
    stopWatch = () => handle.stop();
  };
  await watch();
  harness.resume();

  return {
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    },
    async send(text) {
      const trimmed = text.trim().slice(0, SITE_GUIDE_LIMITS.messageChars);
      if (!trimmed) return "withdrawn";
      const submission = await root.submit({ type: "input", content: trimmed }, context);
      const settled = await submission.wait(context).catch(() => null);
      return settled && settled.status === "unanswered" && !settled.entry ? "withdrawn" : "placed";
    },
    async reset() {
      await stopWatch?.();
      await harness.close(context);
      opened.release();
      try {
        localStorage.removeItem(CONVERSATION_KEY);
      } catch {
        // Private mode: the next id is made in memory.
      }
      if (opened.storage instanceof IndexedDbStorage) await IndexedDbStorage.delete(DATABASE).catch(() => undefined);
      opened = await openStorage();
      activeConversationId = conversationIdFor(opened.storage);
      harness = await Harness.open(opened.storage, { models, registry, settings, identity: { attribution: null } }, context);
      root = await harness.root(context, { agent: { model: MODEL, maxTurns: 6 } });
      await watch();
    },
  };
}
