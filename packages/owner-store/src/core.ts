// What an owner-store domain needs from the store it runs in, wherever that is: the account's
// Durable Object in the cloud (workers/cloud-builder/src/owner-store) or a computer's own store when
// no one is signed in (`local.ts`). Domains written against these types run in both unchanged.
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
  /** Runs what is due as soon as this call ends, rather than at the store's next alarm (a second or more away). */
  soon(): void;
};

export type Migration = {
  id: string;
  statements: string[];
  /**
   * The owner writer generation this migration's semantics need. Applying it raises the owner's
   * durable writer floor to this value first, so a store whose code is older refuses the owner
   * instead of writing old-shape rows past the new rules. Leave it out for purely additive changes
   * an older writer can't misuse.
   */
  writerFloor?: number;
};

/** A call's context in any store. */
export type OwnerCoreContext = {
  ownerId: string;
  caller: OwnerCaller | null;
  db: OwnerDb;
  jobs: OwnerJobs;
  now: number;
};

/** A live view's context in any store: read-only, and `now` makes the view refresh with the clock. */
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

/** A domain that runs in any store: owner calls and live views over SQL, nothing else. */
export type CoreDomain<C extends OwnerCoreContext = OwnerCoreContext, V extends OwnerCoreViewContext = OwnerCoreViewContext> = {
  name: string;
  migrations?: Migration[];
  calls?: { [K in CallName]?: CoreCallDef<K, C> };
  views?: { [K in ViewName]?: CoreViewDef<K, V> };
  internal?: Record<string, (ctx: C, args: unknown) => unknown>;
  purge?: (ctx: C, mode: "reset" | "delete") => { pending: boolean } | Promise<{ pending: boolean }>;
};
