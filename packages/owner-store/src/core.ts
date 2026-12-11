import type { CallArgs, CallName, CallResult, ViewArgs, ViewName, ViewResult } from "@stella/contracts/backend/api";
import type { IdentityLevel } from "@stella/contracts/gateway/api";
import type { Parser } from "./args.js";

export type OwnerCaller = {
  ownerId: string;
  subject: string;
  sessionId: string;
  expiresAtMs: number;
  identityLevel?: IdentityLevel;
  issuedAtMs?: number;
};

export type SqlValue = string | number | null | ArrayBuffer;

export type OwnerDbReader = {
  all<T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]): T[];
  one<T extends Record<string, SqlValue>>(query: string, ...params: SqlValue[]): T | null;
  memory?: Map<string, unknown>;
};

export type OwnerDb = OwnerDbReader & {
  run(query: string, ...params: SqlValue[]): void;
  transaction?<T>(fn: () => T): T;
};

export type OwnerJobs = {
  schedule(kind: string, runAt: number, payload?: unknown, options?: { id?: string }): string;
  cancel(id: string): void;
  soon(): void;
};

export type Migration = {
  id: string;
  statements: string[];
  writerFloor?: number;
};

export type OwnerCoreContext = {
  ownerId: string;
  caller: OwnerCaller | null;
  db: OwnerDb;
  jobs: OwnerJobs;
  now: number;
};

export type OwnerCoreViewContext = {
  ownerId: string;
  caller: OwnerCaller | null;
  db: OwnerDbReader;
  now: number;
};

export type CoreCallDef<K extends CallName, C extends OwnerCoreContext = OwnerCoreContext> = {
  scope: "owner";
  maxBodyBytes?: number;
  parse: Parser<CallArgs<K>>;
  handler: (ctx: C, args: CallArgs<K>) => CallResult<K> | Promise<CallResult<K>>;
};

export type CoreViewDef<K extends ViewName, V extends OwnerCoreViewContext = OwnerCoreViewContext> = {
  parse: Parser<ViewArgs<K>>;
  read: (ctx: V, args: ViewArgs<K>) => ViewResult<K>;
};

export type CoreDomain<C extends OwnerCoreContext = OwnerCoreContext, V extends OwnerCoreViewContext = OwnerCoreViewContext> = {
  name: string;
  migrations?: Migration[];
  calls?: { [K in CallName]?: CoreCallDef<K, C> };
  views?: { [K in ViewName]?: CoreViewDef<K, V> };
  internal?: Record<string, (ctx: C, args: unknown) => unknown>;
  purge?: (ctx: C, mode: "reset" | "delete") => { pending: boolean } | Promise<{ pending: boolean }>;
};
