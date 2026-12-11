import { errorMessage, log } from "./build-session/shared/keys.js";

/**
 * A WorldStore call that failed because the object was busy or briefly gone, not because the request was wrong.
 * Every sandbox of an owner shares one WorldStore, so a burst queues on it and the runtime sheds the excess with
 * "Durable Object is overloaded". Those requests are safe to send again a little later.
 */
export type BusyWorldStore = Readonly<{ kind: "overloaded" | "transient"; message: string }>;

const OVERLOADED =
  /Durable Object is overloaded|Requests queued for too long|Too many requests queued|too much load on Durable Objects|Durable Object overloaded/iu;
const TRANSIENT =
  /Network connection lost|Durable Object reset because its code was updated|disconnected prematurely|Durable Object storage operation exceeded timeout|exceeded its (?:CPU time|memory) limit and was reset|internal error; reference =/iu;

export const busyWorldStore = (error: unknown): BusyWorldStore | null => {
  const message = errorMessage(error);
  const flags = (error && typeof error === "object" ? error : {}) as { overloaded?: unknown; retryable?: unknown };
  if (flags.overloaded === true || OVERLOADED.test(message)) return { kind: "overloaded", message };
  if (flags.retryable === true || TRANSIENT.test(message)) return { kind: "transient", message };
  return null;
};

/**
 * Seconds a client should wait before trying again. Overload waits longer and is spread over a few seconds so the
 * sandboxes that were turned away together don't all come back in the same instant.
 */
export const worldRetryAfterSeconds = (kind: BusyWorldStore["kind"], random = Math.random): number =>
  kind === "overloaded" ? 2 + Math.floor(random() * 4) : 1 + Math.floor(random() * 2);

export const worldBusyResponse = (busy: BusyWorldStore, route: string): Response => {
  const retryAfter = worldRetryAfterSeconds(busy.kind);
  log("info", "world_route_busy", { route, kind: busy.kind, retryAfter, message: busy.message.slice(0, 200) });
  return Response.json(
    {
      error:
        busy.kind === "overloaded"
          ? "The workspace store is busy; try again shortly."
          : "The workspace store restarted; try again shortly.",
      code: "world_busy",
      retryable: true,
    },
    { status: 503, headers: { "cache-control": "no-store", "retry-after": String(retryAfter) } },
  );
};

/** The busy answer when `error` is a busy WorldStore, else null so the caller keeps its own mapping. */
export const busyWorldResponse = (error: unknown, route: string): Response | null => {
  const busy = busyWorldStore(error);
  return busy ? worldBusyResponse(busy, route) : null;
};