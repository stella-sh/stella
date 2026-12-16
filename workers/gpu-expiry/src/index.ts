import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { reconcile, token, validId, type Credential } from "./vast.js";

type Env = {
  GUARDS: DurableObjectNamespace<GpuExpiryGuard>;
  GPU_VAST_KEY: Credential;
};

const ATTEMPT = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_FUNDING_MS = 300_000;
const DAY = 86_400_000;
const reply = (status: number) => new Response(null, { status });

// Only a service binding selecting the named entrypoint can reach the guard.
export default { fetch: () => reply(404) };

export class GpuExpiryService extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    if (request.method !== "POST" || (pathname !== "/arm" && pathname !== "/close")) return reply(404);
    const body = await request.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body.attempt !== "string" || !ATTEMPT.test(body.attempt)) return reply(400);
    const { attempt, provider, instanceId, until } = body;
    const guard = this.env.GUARDS.getByName(attempt);
    if (pathname === "/close") {
      if (Object.keys(body).length !== 1) return reply(400);
      await guard.close();
      return reply(204);
    }
    // No RunPod allocations until they have their own recovery path.
    if (
      provider !== "vast" ||
      typeof until !== "number" ||
      !Number.isSafeInteger(until) ||
      (instanceId !== undefined && !validId(instanceId)) ||
      Object.keys(body).some((key) => !["attempt", "provider", "instanceId", "until"].includes(key))
    )
      return reply(400);
    return reply(await guard.arm({ attempt, instanceId, until }));
  }
}

type Funding = { attempt: string; instanceId?: string; until: number };
type Expired = Funding & { closedAt: number; retries: number; confirmed?: boolean };
type State = Funding | Expired | "done";

// One SQLite-backed object and one alarm per UUID. No lease enumeration,
// callback to the main fleet, cron, SSH access or guest cooperation required.
export class GpuExpiryGuard extends DurableObject<Env> {
  async arm(input: Funding) {
    // Fail admission if this worker cannot read its own credential. Never send
    // the key over RPC or persist it with the attempt.
    try {
      await token(this.env.GPU_VAST_KEY);
    } catch {
      return 503;
    }
    return this.ctx.storage.transaction(async (tx) => {
      const current = await tx.get<State>("guard");
      const now = Date.now();
      if (input.until <= now || input.until > now + MAX_FUNDING_MS) return 400;
      if (current === "done" || (current && ("closedAt" in current || current.until <= now))) return 409;
      if (current?.instanceId && input.instanceId && current.instanceId !== input.instanceId) return 409;
      await tx.put<Funding>("guard", { ...input, instanceId: current?.instanceId ?? input.instanceId });
      await tx.setAlarm(input.until);
      return 204;
    });
  }

  // The fleet has verified deletion. Still recheck for a late allocation,
  // and fence a delayed arm even if close arrived before the first arm.
  async close() {
    await this.ctx.storage.transaction(async (tx) => {
      const state = await tx.get<State>("guard");
      if (!state) return tx.put("guard", "done");
      if (state === "done" || "closedAt" in state) return;
      const closedAt = Date.now();
      await tx.put<Expired>("guard", { ...state, closedAt, retries: 0 });
      await tx.setAlarm(closedAt);
    });
  }

  async alarm() {
    const expired = await this.ctx.storage.transaction(async (tx) => {
      const state = await tx.get<State>("guard");
      if (!state || state === "done") return;
      const now = Date.now();
      if (!("closedAt" in state) && state.until > now) {
        // A stale alarm raced a successful renewal.
        await tx.setAlarm(state.until);
        return;
      }
      const job = "closedAt" in state ? state : { ...state, closedAt: now, retries: 0 };
      // Fence renewals and persist a retry *before* provider I/O, including
      // for crashes and outages longer than the platform's finite retries.
      const delay = Math.min(300_000, 10_000 * 2 ** Math.min(job.retries, 5));
      await tx.put<Expired>("guard", { ...job, retries: job.retries + 1 });
      await tx.setAlarm(now + delay);
      return job;
    });
    if (!expired) return;
    try {
      await reconcile(this.env.GPU_VAST_KEY, expired.attempt, expired.instanceId);
    } catch {
      // Provider errors and bodies may contain secrets or guest arguments.
      console.error("gpu_expiry_retry", expired.attempt, expired.retries + 1);
      return;
    }
    if (!expired.confirmed) console.log("gpu_expiry_confirmed", expired.attempt, expired.instanceId);
    await this.ctx.storage.transaction(async (tx) => {
      const now = Date.now();
      const elapsed = now - expired.closedAt;
      if (elapsed >= DAY) {
        // A final successful readback is required even after 24h. Keep only
        // an inert tombstone so a spent UUID can never be rearmed.
        await tx.put("guard", "done");
        await tx.deleteAlarm();
        return;
      }
      const interval = elapsed < 300_000 ? 15_000 : elapsed < 3_600_000 ? 300_000 : 3_600_000;
      await tx.put<Expired>("guard", { ...expired, retries: 0, confirmed: true });
      await tx.setAlarm(Math.min(now + interval, expired.closedAt + DAY));
    });
  }
}
