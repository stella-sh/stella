import { Effect } from "effect";
import { sessionRevokedBy } from "../session-revocation.js";
import { catalogRoute, type CatalogRequest, type CatalogResult, type CatalogRoute } from "./drive-format.js";
import { RpcError, unwrapRpc } from "./errors.js";
import type { DriveHost } from "./drive-host.js";
import { driveStore, noteWrite } from "./store-home.js";
import type { OwnerViewContext } from "./registry.js";

const retry = () => new RpcError("UNAVAILABLE", "Drive storage is not responding. Retry shortly.", { retryAfterMs: 2_000 });

// Also used on asynchronous subscriber refreshes, which don't go through
// the HTTP call path. Never return a cached catalog result across erasure,
// sign-out or route retirement. A transport error is NOT an empty listing.
export const checkDriveAccess = (ctx: OwnerViewContext): void => {
  const state = ctx.db.one<{ writable: number; closed: number; deletion_hold: number; min_iat_ms: number }>(
    "SELECT writable, closed, deletion_hold, min_iat_ms FROM owner_state WHERE id = 1",
  );
  if (state && (!state.writable || state.closed || state.deletion_hold)) throw retry();
  const caller = ctx.caller;
  if (!caller) return;
  if (caller.ownerId !== ctx.ownerId || caller.expiresAtMs <= Date.now() || sessionRevokedBy({
    minIatMs: state?.min_iat_ms ?? 0,
    sessionIds: ctx.db.one("SELECT 1 FROM revoked_sessions WHERE session_id = ? AND until_ms > ?", caller.sessionId, Date.now())
      ? [caller.sessionId] : [],
  }, caller)) throw new RpcError("UNAUTHENTICATED", "You were signed out. Sign in again to continue.");
};

export const callCatalog = async (
  ctx: OwnerViewContext, route: CatalogRoute, name: string, args: unknown,
  facts: Pick<CatalogRequest, "plan" | "devices" | "crew" | "driveEpoch" | "linkedFileCopiesAllowed"> = {},
  host?: DriveHost,
): Promise<CatalogResult> => {
  checkDriveAccess(ctx);
  const read = /^(?:drive\.(?:list|changes|files|versions|trash|usage)|catalog\.(?:files|link))$/.test(name);
  const ms = read ? 10_000 : 90_000;
  // The arguments say which write it is. Only compared in memory, never logged.
  const write = () => `${name} ${JSON.stringify(args)?.slice(0, 500)}`;
  let result: CatalogResult;
  try {
    const stub = driveStore(ctx, route.incarnation);
    result = await Effect.runPromise(
      Effect.tryPromise(async (): Promise<CatalogResult> => await stub.operate({
        ownerId: ctx.ownerId, incarnation: route.incarnation, ticket: route.ticket,
        ack: route.ack, deadline: Date.now() + ms, ...facts, ...host?.facts(),
      }, name, args, host)).pipe(Effect.timeout(ms)),
    );
  } catch {
    if (!read) noteWrite(ctx.db, write, false);
    throw retry();
  }
  if (!read) noteWrite(ctx.db, write, result.response.ok || result.response.error.code !== "UNAVAILABLE");
  checkDriveAccess(ctx);
  if (catalogRoute(ctx.db, facts.crew?.space)?.incarnation !== route.incarnation) throw retry();
  return result;
};

export const readCatalog = async <T>(ctx: OwnerViewContext, route: CatalogRoute, name: string, args: unknown): Promise<T> =>
  unwrapRpc((await callCatalog(ctx, route, name, args)).response) as T;