import { supportsClaudeFastMode } from "@stella/contracts/claude-usage-limit";
import { isLegacyCloudExecution, type CloudExecutionSelection } from "@stella/contracts/agent-engine";
import type { EngineConnection, EngineSettings } from "@stella/contracts/backend/engines";
import { isAccountProviderId, isComputerOnlyProviderId, type AccountProvider, type ProviderModel, type ProviderSettings } from "@stella/contracts/backend/providers";
import { getProviderDisplayName } from "@stella/contracts/provider-display";
import { normalizeReasoningEffortLevel } from "@stella/contracts/reasoning-effort";
import { boolean, empty, literal, object, optional, string } from "../args.js";
import { RpcError } from "../errors.js";
import { enforceOwnerRateLimit } from "../rate-limit.js";
import type { CoreDomain, OwnerDbReader } from "../core.js";


export type LocalModelOffer = {
  claudeCode: boolean;
  claudeFableOnCredits?: true;
  chatGpt: boolean;
  providers: Array<{ id: string; method: "api_key" | "oauth"; last4?: string }>;
};

export type EngineModel = { id: string; name: string; description?: string };

export type LocalEngineSource = {
  setExecution(execution: CloudExecutionSelection): CloudExecutionSelection | null;
  engineModels(provider: "chatgpt" | "anthropic"): Promise<EngineModel[]>;
  providerModels(provider: string): Promise<ProviderModel[]>;
};

const NO_OFFER: LocalModelOffer = { claudeCode: false, chatGpt: false, providers: [] };

const STELLA_DEFAULT: CloudExecutionSelection = { engine: "stella", provider: "stella", model: "stella/default", reasoningEffort: "medium" };
const MAX_FIELD = 512;

type Row = { selection: string | null; selected_at: number };
type OfferRow = { offer: string; updated_at: number };

const offerOf = (db: OwnerDbReader): { offer: LocalModelOffer; updatedAt: number } => {
  const row = db.one<OfferRow>("SELECT offer, updated_at FROM local_model_offer WHERE id = 1");
  return row ? { offer: JSON.parse(row.offer) as LocalModelOffer, updatedAt: row.updated_at } : { offer: NO_OFFER, updatedAt: 0 };
};


const connectionsOf = (offer: LocalModelOffer, updatedAt: number): EngineConnection[] => [
  ...(offer.claudeCode
    ? [{ provider: "anthropic" as const, accountId: "local", label: "Claude Code", active: true, ...(offer.claudeFableOnCredits ? { fableUsesCredits: true as const } : {}), places: [{ kind: "device" as const, deviceId: "local", isDefault: true, active: true, updatedAt }], updatedAt }]
    : []),
  ...(offer.chatGpt ? [{ provider: "chatgpt" as const, accountId: "local", label: "ChatGPT", active: true, updatedAt }] : []),
];

const providerOf = (entry: LocalModelOffer["providers"][number], updatedAt: number): AccountProvider => {
  const label = getProviderDisplayName(entry.id);
  const connected = entry.method === "oauth" ? "Signed in" : entry.last4 ? `API key ending ${entry.last4}` : "API key";
  return { id: entry.id, label, authMethods: [], connection: { method: entry.method, status: "ok", label: connected, updatedAt } };
};

const selectionOf = (db: OwnerDbReader): { selection: CloudExecutionSelection | null; selectedAt: number | null } => {
  const row = db.one<Row>("SELECT selection, selected_at FROM local_engine WHERE id = 1");
  if (!row) return { selection: null, selectedAt: null };
  return { selection: row.selection ? (JSON.parse(row.selection) as CloudExecutionSelection) : null, selectedAt: row.selected_at };
};

const record = (db: { one: OwnerDbReader["one"]; run(sql: string, ...params: unknown[]): unknown }, selection: CloudExecutionSelection | null, now: number) => {
  const json = selection ? JSON.stringify(selection) : null;
  const row = db.one<Row>("SELECT selection, selected_at FROM local_engine WHERE id = 1");
  if (row && row.selection === json) return;
  db.run(
    `INSERT INTO local_engine (id, selection, selected_at) VALUES (1, ?, ?)
     ON CONFLICT (id) DO UPDATE SET selection = excluded.selection, selected_at = excluded.selected_at`,
    json,
    now,
  );
};

const parseExecution = (value: unknown, path = "execution"): CloudExecutionSelection => {
  const raw = object({ fastMode: optional(boolean()), engine: string({ max: MAX_FIELD }), provider: string({ max: MAX_FIELD }), model: string({ min: 1, max: MAX_FIELD }), reasoningEffort: string({ min: 1, max: MAX_FIELD }) })(value, path);
  const pair = `${raw.engine}/${raw.provider}`;
  const known =
    pair === "stella/stella" ||
    pair === "anthropic/anthropic" ||
    pair === "chatgpt/chatgpt" ||
    (raw.engine === "provider" && (isAccountProviderId(raw.provider) || isComputerOnlyProviderId(raw.provider)));
  if (!known || !raw.model.trim()) throw new RpcError("BAD_REQUEST", `${path} isn't a model this computer can run.`);
  return {
    engine: raw.engine,
    provider: raw.provider,
    model: raw.model.trim(),
    ...(raw.fastMode && (raw.engine === "chatgpt" || (raw.engine === "anthropic" && supportsClaudeFastMode(raw.model))) ? { fastMode: true } : {}),
    reasoningEffort: raw.reasoningEffort === "none" ? "none" : normalizeReasoningEffortLevel(raw.reasoningEffort),
  } as CloudExecutionSelection;
};

export const createLocalEngines = (source: LocalEngineSource): CoreDomain => ({
  name: "localEngines",
  migrations: [
    {
      id: "localEngines.1-init",
      statements: [
        `CREATE TABLE local_engine (
           id INTEGER PRIMARY KEY CHECK (id = 1),
           selection TEXT,
           selected_at INTEGER NOT NULL
         )`,
      ],
    },
    {
      id: "localEngines.2-offer",
      statements: [
        `CREATE TABLE local_model_offer (
           id INTEGER PRIMARY KEY CHECK (id = 1),
           offer TEXT NOT NULL,
           updated_at INTEGER NOT NULL
         )`,
      ],
    },
  ],
  calls: {
    "engines.setExecution": {
      scope: "owner",
      parse: object({ execution: parseExecution }),
      handler: (ctx, args) => {
        enforceOwnerRateLimit(ctx.db, ctx.now, "engines.setExecution", { count: 60, windowMs: 60_000 }, "Too many model changes. Please wait a moment.");
        record(ctx.db, source.setExecution(args.execution), ctx.now);
        return null;
      },
    },
    "engines.listModels": {
      scope: "owner",
      parse: object({ provider: literal("chatgpt", "anthropic") }),
      handler: async (ctx, args) => {
        enforceOwnerRateLimit(ctx.db, ctx.now, "engines.listModels", { count: 60, windowMs: 60_000 }, "Too many model list requests. Please wait a moment.");
        const { offer } = offerOf(ctx.db);
        if (!(args.provider === "anthropic" ? offer.claudeCode : offer.chatGpt)) return null;
        return { models: await source.engineModels(args.provider) };
      },
    },
    "providers.listModels": {
      scope: "owner",
      parse: object({ provider: string({ min: 1, max: 64 }) }),
      handler: async (ctx, args) => {
        enforceOwnerRateLimit(ctx.db, ctx.now, "providers.listModels", { count: 60, windowMs: 60_000 }, "Too many model list requests. Please wait a moment.");
        if (!offerOf(ctx.db).offer.providers.some((entry) => entry.id === args.provider)) {
          throw new RpcError("NOT_FOUND", `This computer isn't signed in to ${getProviderDisplayName(args.provider)}.`);
        }
        return { models: await source.providerModels(args.provider) };
      },
    },
  },
  views: {
    "engines.get": {
      parse: empty(),
      read: (ctx): EngineSettings => {
        const { selection, selectedAt } = selectionOf(ctx.db);
        const { offer, updatedAt } = offerOf(ctx.db);
        const chosen = selection ?? STELLA_DEFAULT;
        return {
          execution: isLegacyCloudExecution(chosen) ? chosen : { ...STELLA_DEFAULT, reasoningEffort: chosen.reasoningEffort },
          ...(selection ? { selection } : {}),
          selectedAt,
          connections: connectionsOf(offer, updatedAt),
          chatGptRegistrations: [],
        };
      },
    },
    "providers.get": {
      parse: empty(),
      read: (ctx): ProviderSettings => {
        const { offer, updatedAt } = offerOf(ctx.db);
        return { providers: offer.providers.map((entry) => providerOf(entry, updatedAt)) };
      },
    },
  },
  internal: {
    "engines.observe": (ctx, args) => {
      record(ctx.db, (args as { selection?: CloudExecutionSelection | null }).selection ?? null, ctx.now);
      return null;
    },
    "engines.observeOffer": (ctx, args) => {
      const json = JSON.stringify((args as { offer: LocalModelOffer }).offer);
      const row = ctx.db.one<OfferRow>("SELECT offer, updated_at FROM local_model_offer WHERE id = 1");
      if (row?.offer === json) return null;
      ctx.db.run(
        `INSERT INTO local_model_offer (id, offer, updated_at) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET offer = excluded.offer, updated_at = excluded.updated_at`,
        json,
        ctx.now,
      );
      return null;
    },
  },
});
