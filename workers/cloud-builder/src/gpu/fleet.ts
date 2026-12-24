import { isUncappedAccount } from "@stella/contracts/uncapped-accounts";
import { guardExpiry, heartbeatHost } from "./expiry.js";
import { watchVast } from "./guest-expiry.js";
import { DurableObject } from "cloudflare:workers";
import type { GpuRental, GpuTaskArgs, GpuTaskResult } from "@stella/contracts/backend/gpu";
import { MICRO_CENTS_PER_USD } from "@stella/contracts/billing-tariffs";
import { newKeys, openKey } from "./ssh.js";
import { ownerGateStub } from "../rpc-release.js";
import { bootstrap } from "./bootstrap.js";
import { catalog, providers, Quotes } from "./catalog.js";
import { healthy, type Health } from "./health.js";
import { GPU_HOLD_SECONDS, cappedGpuSeconds, gpuCentsPerHour, maxConcurrent } from "./policy.js";
import { GpuNotSubmitted, type GpuOffer } from "./provider.js";
import { rememberVastAttempt } from "./reconcile.js";
import { alertGpuCosts, alertGpuRates } from "./alerts.js";
import { draining, expiryConfigured, GPU_GUARDS, settings } from "./settings.js";

type Task = Exclude<GpuTaskArgs, { action: "rent" }>;
type Rent = Extract<GpuTaskArgs, { action: "rent" }>;
type Lease = {
  id: string;
  owner: string;
  ownerGeneration: string;
  threadId: string;
  conversationId: string;
  requestId: string;
  offer: GpuOffer;
  centsPerHour: number;
  maxRate: number;
  capCents?: number;
  attempt: string;
  previous: string[];
  instance?: string;
  endpoint?: { host: string; port: number };
  sealed?: string;
  hostKey?: string;
  phase: "queued" | "reserving" | "creating" | "booting" | "running" | "stopping" | "finished";
  created: number;
  started?: number;
  health?: Health;
  fundedUntil?: number;
  pulse?: string;
  guestUntil?: number;
  charged: number;
  meterAt?: number;
  remindAt?: number;
  // Failed preflights cost the owner nothing, even on delayed cleanup.
  accepted?: boolean;
  inspectAt?: number;
  stoppedAt?: number;
  reason?: string;
  message?: string;
  retry?: boolean;
  verified?: boolean;
};
const failure = (message: string): GpuTaskResult => ({ status: "failed", message });
const seconds = (l: Lease) => {
  if (!l.started || !l.accepted) return 0;
  const end = Math.min(l.stoppedAt ?? Date.now(), l.fundedUntil ?? Infinity, l.guestUntil ?? Infinity);
  return Math.max(0, Math.ceil((end - l.started) / 1000));
};
const publicRental = (l: Lease): GpuRental => ({
  leaseId: l.id,
  provider: l.offer.provider,
  threadId: l.threadId,
  gpu: l.offer.gpuTypeId,
  instanceId: l.instance,
  machineId: l.instance,
  replacements: l.previous.length,
  centsPerHour: l.centsPerHour,
  seconds: seconds(l),
  chargedUsd: l.charged / MICRO_CENTS_PER_USD,
  capCents: l.capCents,
  status:
    l.phase === "finished"
      ? l.reason === "failed"
        ? "failed"
        : "stopped"
      : l.phase === "running" || (l.phase === "stopping" && !l.retry)
        ? l.phase
        : "starting",
});
const status = (l: Lease): GpuTaskResult => ({
  ...publicRental(l),
  verified: l.verified,
  reason: l.reason,
  message: l.message,
  health: l.health,
  ...(l.capCents && l.started ? { deadline: l.started + cappedGpuSeconds(l.centsPerHour, l.capCents) * 1000 } : {}),
});
const now = () => Date.now();
type Uncertain = { provider: GpuOffer["provider"]; expires: number; checkAt: number };
// A Vast host can advertise a fresh ask ID immediately after a failure.
const offerKey = (o: GpuOffer) => (o.provider === "vast" ? o.offerId.split(":", 2).join(":") : o.offerId);

// One durable control plane, separate from the owner and the task. All
// mutating callbacks re-read the lease after I/O. Only the alarm driver creates
// machines; it journals the attempt before the POST and never replays it.
export class GpuFleet extends DurableObject<Cloudflare.Env> {
  #quotes = new Quotes(this.ctx.storage.sql);
  #busy = new Set<string>();
  #costSweep?: Promise<void>;
  get #kv() {
    return this.ctx.storage.kv;
  }
  // A Worker secret update need not restart a busy Durable Object. Make the
  // object that admits rentals the authority. Storage's output gate ensures
  // the pause is durable before the admin response leaves the object.
  #incarnation = crypto.randomUUID();
  #paused(provider: GpuOffer["provider"]) {
    const paused = this.#kv.get<string>("drain") ?? "off";
    return draining(this.env, provider) || paused === "all" || paused === provider;
  }
  async drain(mode?: "off" | "all" | "runpod" | "vast") {
    if (mode !== undefined) this.#kv.put("drain", mode);
    const enabled = providers(this.env);
    return {
      drain: this.#kv.get<string>("drain") ?? "off",
      admitting: Object.keys(enabled).filter((p) => !this.#paused(p as GpuOffer["provider"])),
      active: this.#active().length,
      incarnation: this.#incarnation,
    };
  }
  async #catalog(needs: GpuOffer["needs"]) {
    // Recheck after provider I/O too: an admin may have paused during a quote.
    const { offers, unavailable } = await catalog(this.env, needs, (p) => this.#paused(p));
    return { offers: offers.filter((o) => !this.#paused(o.provider)), unavailable };
  }
  #get(id: string) {
    return this.#kv.get<Lease>(`lease:${id}`);
  }
  #save(l: Lease) {
    this.#kv.put(`lease:${l.id}`, l);
  }
  #active() {
    return Array.from(this.#kv.list<Lease>({ prefix: "lease:" }), ([, l]) => l);
  }
  #owner(l: Lease) {
    return ownerGateStub(this.env.OWNER_GATES, l.owner);
  }
  #update(id: string, patch: Partial<Lease>) {
    const current = this.#get(id)!;
    const next = { ...current, ...patch };
    this.#save(next);
    return next;
  }
  async #arm(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (!current || current > at) await this.ctx.storage.setAlarm(at);
  }

  async heartbeat(id: string, capability: string) {
    const l = this.#get(id);
    const at = now();
    if (!l || l.pulse !== capability || !l.fundedUntil || !l.started) return null;
    if (l.phase !== "creating" && l.phase !== "booting" && l.phase !== "running") return null;
    // A missed cutoff is terminal. Never resurrect a guest that may have
    // already destroyed itself or extend beyond the last confirmed reserve.
    if ((l.guestUntil ?? l.fundedUntil) <= at) return { now: at, until: at };
    const until = Math.min(l.fundedUntil, at + GPU_GUARDS.maxSilenceSeconds * 1000);
    this.#update(id, { guestUntil: until });
    return { now: at, until };
  }

  async rent(owner: string, ownerGeneration: string, args: Rent): Promise<GpuTaskResult> {
    const key = `request:${owner}:${args.requestId}`;
    const existing = this.#kv.get<string>(key);
    if (existing) {
      const old = this.#get(existing) ?? this.#kv.get<Lease>(`closed:${existing}`);
      return old && old.threadId === args.threadId
        ? status(old)
        : failure("That rental request has already been used.");
    }
    const quote = this.#quotes.forOwner(owner, args.offerId);
    if (!quote || (args.needs && JSON.stringify(quote.offer.needs) !== JSON.stringify(args.needs)))
      return failure("Please list GPUs again for a fresh quote with those requirements.");
    if (!providers(this.env)[quote.offer.provider] || this.#paused(quote.offer.provider))
      return failure("Provider paused. List GPUs again for other offers.");
    if (args.maxCentsPerHour && quote.centsPerHour > args.maxCentsPerHour)
      return failure("The quoted rate exceeds the hourly limit.");
    if (!isUncappedAccount(this.env, owner) && this.#active().filter((l) => l.owner === owner).length >= maxConcurrent)
      return failure(`You already have ${maxConcurrent} GPU rentals. Stop one first.`);
    const l: Lease = {
      id: crypto.randomUUID(),
      owner,
      ownerGeneration,
      threadId: args.threadId,
      conversationId: args.conversationId,
      requestId: args.requestId,
      offer: quote.offer,
      centsPerHour: quote.centsPerHour,
      maxRate: args.maxCentsPerHour ?? quote.centsPerHour,
      capCents: args.capCents,
      attempt: crypto.randomUUID(),
      previous: [],
      phase: "queued",
      created: now(),
      charged: 0,
    };
    this.#save(l);
    this.#kv.put(key, l.id);
    await this.#arm(now());
    return status(l);
  }

  async task(owner: string, args: Task, generation?: string): Promise<GpuTaskResult> {
    if (args.action === "list" || (args.action === "status" && !args.leaseId)) {
      const rentals = this.#active()
        .filter((l) => l.owner === owner)
        .map(publicRental);
      if (args.action === "status") return { status: rentals.length ? "available" : "idle", rentals };
      const { offers, unavailable } = await this.#catalog(args.needs ?? {});
      this.#quotes.prune();
      return {
        status: "available",
        rentals,
        offers: offers.slice(0, 50).map((o) => this.#quotes.issue(owner, o)),
        ...(unavailable.length ? { message: `Could not check ${unavailable.join(", ")}.` } : {}),
      };
    }
    const id = args.leaseId!;
    const l = this.#get(id) ?? this.#kv.get<Lease>(`closed:${id}`);
    if (!l || l.owner !== owner) return failure("GPU rental not found.");
    if (l.phase === "finished") return status(l);
    if (args.action === "stop") {
      this.#stop(l, "requested", "Stopped by a task.");
      await this.#arm(now());
      return status(this.#get(id) ?? this.#kv.get<Lease>(`closed:${id}`)!);
    }
    // A monitor can see the cost and stop the lease, never the SSH identity.
    if (
      args.action !== "status" ||
      l.threadId !== args.threadId ||
      l.conversationId !== args.conversationId ||
      generation !== l.ownerGeneration
    )
      return status(l);
    const endpoint = l.endpoint;
    if (l.pulse && (l.guestUntil ?? 0) <= now()) return status(l);
    if (!endpoint || !l.sealed || !l.hostKey || (l.fundedUntil ?? 0) <= now()) return status(l);
    if (l.phase === "booting" && args.probe && args.probe.attempt === l.attempt) {
      const { ok, health } = args.probe;
      if (!ok || !health || !healthy(health, l.offer)) {
        this.#stop(l, "failed", "The GPU did not pass its SSH, hardware or network check.", true);
      } else {
        this.#update(id, {
          health,
          phase: "running",
          accepted: true,
          meterAt: now(),
          remindAt: l.started! + settings(this.env)!.reminderMs,
        });
      }
      await this.#arm(now());
    }
    if (l.phase !== "running" && l.phase !== "booting") return status(l);
    const privateKey = await openKey(this.env, l, l.sealed);
    const current = this.#get(id) ?? this.#kv.get<Lease>(`closed:${id}`)!;
    if (
      current.attempt !== l.attempt ||
      !current.sealed ||
      current.endpoint?.host !== endpoint.host ||
      current.endpoint.port !== endpoint.port ||
      (current.fundedUntil ?? 0) <= now()
    )
      return status(current);
    return {
      ...status(current),
      ssh: { ...endpoint, user: "root", privateKey, hostKey: l.hostKey },
      ...(current.phase === "booting" ? { probeAttempt: l.attempt } : {}),
    };
  }
  #stop(l: Lease, reason: string, message: string, retry = false) {
    this.#update(l.id, {
      phase: "stopping",
      stoppedAt: l.stoppedAt ?? now(),
      reason,
      message,
      retry,
      sealed: undefined,
      hostKey: undefined,
      endpoint: undefined,
    });
  }

  async #start(l: Lease) {
    const provider = providers(this.env)[l.offer.provider];
    const config = settings(this.env);
    if (!provider || !config || this.#paused(l.offer.provider)) return this.#stop(l, "failed", "The GPU provider is unavailable.");
    this.#update(l.id, { phase: "reserving" });
    const hold = await this.#owner(l).reserveGpu({
      leaseId: l.attempt,
      ownerGeneration: l.ownerGeneration,
      provider: l.offer.provider,
      sku: l.offer.gpuTypeId,
      centsPerHour: l.centsPerHour,
      providerUsdPerHour: l.offer.usdPerHour,
      ...(l.capCents ? { capMicroCents: l.capCents * (MICRO_CENTS_PER_USD / 100) } : {}),
    });
    if (!hold.reserved) return this.#stop(l, "balance", hold.message);
    const keys = await newKeys(this.env, l).catch(() => null);
    if (!keys) return this.#stop(l, "failed", "Secure GPU key storage is unavailable.");
    if (this.#get(l.id)?.phase !== "reserving") return;
    if (this.#paused(l.offer.provider)) return this.#stop(l, "failed", "Provider paused.");
    if (hold.fundedUntil <= now()) return this.#stop(l, "balance", "Not enough usage left to start the GPU.");
    const pulse = crypto.randomUUID();
    let supervisor: string;
    try {
      if (l.offer.provider !== "vast") throw new Error("Unprotected GPU provider");
      supervisor = watchVast({ host: heartbeatHost(this.env), capability: `${l.id}.${pulse}`, until: hold.fundedUntil });
      await guardExpiry(this.env, { attempt: l.attempt, provider: l.offer.provider, until: hold.fundedUntil });
    } catch {
      return this.#stop(l, "failed", "The independent GPU expiry service is unavailable.");
    }
    const held = this.#get(l.id);
    if (held?.phase !== "reserving" || held.attempt !== l.attempt) return;
    if (this.#paused(l.offer.provider) || hold.fundedUntil <= now()) {
      return this.#stop(held, "failed", "GPU offer paused or expired before startup.");
    }
    this.#update(l.id, {
      phase: "creating",
      pulse,
      sealed: keys.sealed,
      hostKey: keys.hostKey,
      fundedUntil: hold.fundedUntil,
      started: now(),
    });
    // Never repeat a POST if the response or the Durable Object was lost.
    await this.ctx.storage.sync();
    let machine;
    try {
      machine = await provider.create(l.attempt, l.offer, supervisor + bootstrap(keys.publicKey, keys.hostSecret));
    } catch (error) {
      // Provider adapters use sanitized errors; never include request data.
      console.error(
        "gpu_create_failed",
        l.attempt,
        error instanceof Error ? error.message.slice(0, 150) : "allocation failed",
      );
      if (error instanceof GpuNotSubmitted) this.#update(l.id, { started: undefined });
      if (this.#get(l.id)?.phase === "creating")
        this.#stop(l, "failed", "GPU allocation failed or the quote changed.", true);
      return;
    }
    this.ctx.waitUntil(alertGpuRates(this.env, this.ctx.storage, this.#active()));
    const current = this.#get(l.id)!;
    this.#update(l.id, {
      instance: machine.id,
      ...(current.phase === "creating"
        ? { phase: "booting", endpoint: machine.status.toUpperCase() === "RUNNING" ? machine.ssh : undefined }
        : {}),
    });
  }

  async #meter(l: Lease) {
    const receipt = await this.#owner(l).settleGpu({
      leaseId: l.attempt,
      seconds: seconds(l),
      startedAt: l.started,
      final: false,
    });
    const current = this.#update(l.id, { charged: receipt.chargedMicroCents, meterAt: now() + GPU_GUARDS.meterMs });
    if (current.phase === "stopping") return;
    if (receipt.stop) {
      const cap = l.capCents && seconds(l) >= cappedGpuSeconds(l.centsPerHour, l.capCents);
      this.#stop(current, cap ? "cap" : "balance", cap ? "The GPU reached its spending cap." : receipt.message);
      return;
    }
    // Never tell a guest it can outlive the independent provider cleanup.
    // Legacy machines cannot gain an in-guest switch in place, but can be
    // armed on their next metering tick. Billing rounds up to whole seconds.
    const until = Math.min(receipt.fundedUntil, now() + GPU_HOLD_SECONDS * 1000);
    if (current.pulse || expiryConfigured(this.env, current.offer.provider)) {
      await guardExpiry(this.env, {
        attempt: current.attempt,
        provider: current.offer.provider,
        instanceId: current.instance,
        until,
      });
      if (this.#get(l.id)?.phase === "stopping") return;
    }
    this.#update(l.id, { fundedUntil: until });
  }

  async #remind(l: Lease) {
    const dueAt = l.remindAt!;
    const result: import("@stella/contracts/backend/protocol").RpcResponse = await this.#owner(l).ownerInternal({
      name: "gpu.remind",
      ownerGeneration: l.ownerGeneration,
      args: {
        ownerGeneration: l.ownerGeneration,
        conversationId: l.conversationId,
        threadId: l.threadId,
        leaseId: l.id,
        dueAt,
        seconds: seconds(l),
        centsPerHour: l.centsPerHour,
        chargedUsd: l.charged / MICRO_CENTS_PER_USD,
        gpu: `${l.offer.gpuCount} × ${l.offer.gpuTypeId} (${l.offer.provider}, ${l.instance})`,
      },
    });
    if (!result.ok) throw new Error("GPU reminder not accepted");
    const interval = settings(this.env)!.reminderMs;
    this.#update(l.id, { remindAt: dueAt + Math.max(1, Math.floor((now() - dueAt) / interval) + 1) * interval });
  }

  async #running(l: Lease) {
    const provider = providers(this.env)[l.offer.provider];
    if (!provider || !l.instance) throw new Error("Missing GPU provider or instance");
    if (l.pulse && l.guestUntil && l.guestUntil <= now() && l.guestUntil < l.fundedUntil!) {
      return this.#stop(l, "expired", "The GPU did not renew its safety timer.");
    }
    if (l.phase === "booting" && now() - l.started! >= GPU_GUARDS.bootMs)
      return this.#stop(l, "failed", "The GPU did not come online over SSH.", true);
    if (!l.meterAt || l.meterAt <= now() || l.fundedUntil! <= now() || (l.remindAt && l.remindAt <= now())) {
      await this.#meter(l);
      l = this.#get(l.id)!;
      if (l.phase === "stopping") return;
    }
    if (l.remindAt && now() >= l.remindAt) await this.#remind(l);
    if ((l.inspectAt ?? 0) <= now()) {
      this.#update(l.id, { inspectAt: now() + (l.health ? 60_000 : 10_000) });
      const machine = await provider.get(l.attempt, l.instance!);
      const latest = this.#get(l.id)!;
      if (
        (latest.phase === "booting" || latest.phase === "running") &&
        machine?.status.toUpperCase() === "RUNNING" &&
        machine.ssh &&
        (machine.ssh.host !== latest.endpoint?.host || machine.ssh.port !== latest.endpoint.port)
      )
        this.#update(l.id, { endpoint: machine.ssh });
      if (
        latest.phase !== "stopping" &&
        (!machine || ["STOPPED", "EXITED", "FAILED", "ERROR"].includes(machine.status.toUpperCase()))
      ) {
        this.#stop(latest, "failed", "The provider lost the GPU.", !latest.health);
      }
    }
  }

  async #finish(l: Lease) {
    const provider = providers(this.env)[l.offer.provider];
    if (!provider) throw new Error("Cannot verify cleanup without the GPU provider");
    if (l.started && !l.verified) {
      // The random attempt label is durable before submission. Reconcile even
      // when the host started but the provider never returned its ID.
      if (l.instance) {
        // Both adapters confirm deletion by immutable ID. A second list for
        // the same allocation can be stale or throttle unrelated cleanups.
        await provider.destroy(l.attempt, l.instance);
      } else {
        const matches = await provider.list(l.attempt);
        for (const machine of matches) await provider.destroy(l.attempt, machine.id);
        this.#kv.put<Uncertain>(`uncertain:${l.attempt}`, {
          provider: l.offer.provider,
          checkAt: now() + 15_000,
          expires: now() + GPU_GUARDS.retentionMs,
        });
      }
      // A lost create response stays guarded by its exact attempt label.
      if (l.pulse && l.instance) {
        this.ctx.waitUntil(
          guardExpiry(this.env, { attempt: l.attempt }).catch(() => {
            console.warn("gpu_expiry_close_retry", l.attempt);
          }),
        );
      }
      this.#update(l.id, { verified: true });
    }
    const receipt = await this.#owner(l).settleGpu({
      leaseId: l.attempt,
      seconds: seconds(l),
      startedAt: l.started,
      final: true,
      providerSeconds: l.started ? Math.max(0, Math.ceil((now() - l.started) / 1000)) : 0,
    });
    rememberVastAttempt(this.ctx.storage, l);
    l = this.#update(l.id, {
      charged: receipt.chargedMicroCents,
      verified: true,
      sealed: undefined,
      hostKey: undefined,
      endpoint: undefined,
    });
    if (l.retry && !l.health && l.previous.length < GPU_GUARDS.maxReplacements) {
      const { offers } = await this.#catalog(l.offer.needs);
      const excluded = [...l.previous, offerKey(l.offer)];
      const candidates = offers.filter(
        (o) =>
          o.vramGb >= l.offer.vramGb && (!l.offer.secure || o.secure) && gpuCentsPerHour(o.usdPerHour) <= l.maxRate,
      );
      // A RunPod quote names a pool, not an individual host. A fresh
      // allocation from that pool is still possible when it's the only fit.
      const next =
        candidates.find((o) => !excluded.includes(offerKey(o))) ??
        candidates.find((o) => o.provider === "runpod" && offerKey(o) === offerKey(l.offer));
      if (next && this.#get(l.id)?.retry) {
        this.#save({
          id: l.id,
          owner: l.owner,
          ownerGeneration: l.ownerGeneration,
          threadId: l.threadId,
          conversationId: l.conversationId,
          requestId: l.requestId,
          capCents: l.capCents,
          maxRate: l.maxRate,
          created: l.created,
          phase: "queued",
          attempt: crypto.randomUUID(),
          previous: excluded,
          offer: next,
          centsPerHour: gpuCentsPerHour(next.usdPerHour),
          charged: 0,
        });
        return;
      }
    }
    this.#kv.put<Lease>(`closed:${l.id}`, { ...this.#get(l.id)!, phase: "finished" });
    this.#kv.delete(`lease:${l.id}`);
  }

  async #drive(l: Lease) {
    if (this.#busy.has(l.id)) return;
    this.#busy.add(l.id);
    try {
      if (l.phase === "queued" || l.phase === "reserving") await this.#start(l);
      else if (l.phase === "creating") this.#stop(l, "failed", "Interrupted GPU allocation.");
      else if (l.phase === "running" || l.phase === "booting") await this.#running(l);
      const current = this.#get(l.id);
      if (current?.phase === "stopping") await this.#finish(current);
    } catch {
      const current = this.#get(l.id);
      console.error("gpu_control_retry", l.id, current?.phase);
      if (current && current.phase !== "stopping" && current.fundedUntil && current.fundedUntil <= now()) {
        this.#stop(current, "balance", "Could not renew the GPU usage hold.");
      }
    } finally {
      this.#busy.delete(l.id);
    }
  }

  async alarm() {
    const active = this.#active();
    if (!active.length) return await this.#reconcile();
    // Arm the watchdog before any network operation. A subsequent alarm or
    // hourly reconciliation takes over after an interrupted Worker.
    await this.#arm(now() + 5_000);
    await Promise.all(active.map((l) => this.#drive(l)));
    const next = this.#active();
    await this.#reconcile();
    for (const l of next) {
      const tick = l.phase === "running" ? 5_000 : 1_500;
      await this.#arm(Math.min(now() + tick, l.fundedUntil && l.fundedUntil > now() ? l.fundedUntil : Infinity));
    }
  }

  // Independent backup sweep. Never touch a machine merely because it has a
  // familiar prefix: only reconcile exact attempt UUIDs recorded by this DO.
  async sweep() {
    this.#quotes.prune();
    if (this.#active().length) await this.#arm(now());
    for (const [key, l] of Array.from(this.#kv.list<Lease>({ prefix: "closed:" }))) {
      rememberVastAttempt(this.ctx.storage, l, l.stoppedAt);
      if (now() - l.stoppedAt! > GPU_GUARDS.retentionMs) {
        this.#kv.delete(`request:${l.owner}:${l.requestId}`);
        this.#kv.delete(key);
      }
    }
    await Promise.all([
      this.#reconcile(true),
      this.#costSweep ??= alertGpuCosts(this.env, this.ctx.storage, this.#active()).finally(() => {
        this.#costSweep = undefined;
      }),
      alertGpuRates(this.env, this.ctx.storage, this.#active()),
    ]);
  }

  async #reconcile(backup = false) {
    const adapters = providers(this.env);
    for (const [key, data] of Array.from(this.#kv.list<Uncertain>({ prefix: "uncertain:" }))) {
      if (!backup) {
        // Recheck lost allocations promptly for the first five minutes. The
        // independent hourly sweep continues to cover late responses for a day.
        if (now() > data.expires - GPU_GUARDS.retentionMs + 300_000) continue;
        await this.#arm(Math.max(data.checkAt, now() + 15_000));
        if (data.checkAt > now()) continue;
        this.#kv.put(key, { ...data, checkAt: now() + 30_000 });
      }
      const attempt = key.slice("uncertain:".length);
      const provider = adapters[data.provider];
      if (!provider) continue;
      for (const m of await provider.list(attempt)) await provider.destroy(attempt, m.id);
      if (data.expires < now()) this.#kv.delete(key);
    }
  }
}
