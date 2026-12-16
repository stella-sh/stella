import { DurableObject } from "cloudflare:workers";
import type { GpuRental, GpuTaskArgs, GpuTaskResult } from "@stella/contracts/backend/gpu";
import { MICRO_CENTS_PER_USD } from "@stella/contracts/billing-tariffs";
import { sha256Hex } from "../hash.js";
import { constantTimeEqual, mintWebhookToken } from "../media/fal.js";
import { ownerGateStub } from "../rpc-release.js";
import { bootstrap } from "./bootstrap.js";
import { catalog, providers, Quotes } from "./catalog.js";
import { healthy, operationResult, type Exchange, type Health } from "./exchange.js";
import { gpuCentsPerHour, maxConcurrent } from "./policy.js";
import type { GpuOffer } from "./provider.js";
import { GPU_GUARDS, settings } from "./settings.js";

type Task = Exclude<GpuTaskArgs, { action: "rent" }>;
type Rent = Extract<GpuTaskArgs, { action: "rent" }>;
type Command = Extract<Task, { action: "exec" | "upload" | "download" }>;
type Operation = { id: string; op?: Command; result?: GpuTaskResult };
type Reply = {
  stop?: boolean;
  probe?: boolean;
  operationId?: string;
  op?: Omit<Command, "conversationId" | "threadId" | "leaseId">;
};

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
  callbackHash?: string;
  phase: "queued" | "reserving" | "creating" | "booting" | "running" | "stopping" | "finished";
  created: number;
  started?: number;
  health?: Health;
  lastSeen?: number;
  fundedUntil?: number;
  charged: number;
  meterAt?: number;
  remindAt?: number;
  // Health callbacks can arrive before the provider confirms the allocation.
  // Billing starts only after both succeed, including on a delayed close.
  accepted?: boolean;
  inspectAt?: number;
  stoppedAt?: number;
  reason?: string;
  message?: string;
  retry?: boolean;
  verified?: boolean;
};
const failure = (message: string): GpuTaskResult => ({ status: "failed", message });
const seconds = (l: Lease) =>
  l.started && l.accepted
    ? Math.max(0, Math.ceil((Math.min(l.stoppedAt ?? Date.now(), l.fundedUntil ?? Infinity) - l.started) / 1000))
    : 0;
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
  ...(l.capCents && l.started ? { deadline: l.started + Math.floor((l.capCents * 3600) / l.centsPerHour) * 1000 } : {}),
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
  #wake = new Map<string, () => void>();
  get #kv() {
    return this.ctx.storage.kv;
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
    if (args.maxCentsPerHour && quote.centsPerHour > args.maxCentsPerHour)
      return failure("The quoted rate exceeds the hourly limit.");
    if (this.#active().filter((l) => l.owner === owner).length >= maxConcurrent)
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

  async task(owner: string, args: Task): Promise<GpuTaskResult> {
    if (args.action === "list" || (args.action === "status" && !args.leaseId)) {
      const rentals = this.#active()
        .filter((l) => l.owner === owner)
        .map(publicRental);
      if (args.action === "status") return { status: rentals.length ? "available" : "idle", rentals };
      const { offers, unavailable } = await catalog(this.env, args.needs ?? {});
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
    if (args.action === "status" || l.phase === "finished") return status(l);
    if (args.action === "stop") {
      this.#stop(l, "requested", "Stopped by a task.");
      await this.#arm(now());
      return status(this.#get(id) ?? this.#kv.get<Lease>(`closed:${id}`)!);
    }
    if (l.threadId !== args.threadId || l.conversationId !== args.conversationId)
      return failure("Only the renting task can run code or access files on this GPU.");
    if (l.phase !== "running" || (l.fundedUntil ?? 0) <= now())
      return failure("The GPU isn't running. Check its status.");
    const prev = this.#kv.get<Operation>(`op:${id}`);
    if (args.action === "result") {
      if (!prev || prev.id !== args.operationId) return failure("That GPU operation is no longer available.");
      return prev.result ?? { status: "pending", operationId: prev.id };
    }
    if (prev?.op) return failure("Another GPU operation is still running.");
    const operationId = crypto.randomUUID();
    this.#kv.put<Operation>(`op:${id}`, { id: operationId, op: args });
    this.#wake.get(id)?.();
    return { status: "pending", operationId };
  }

  async exchange(hash: string, input: Exchange): Promise<Reply> {
    const id = input.leaseId;
    let l = this.#get(id);
    if (!l?.callbackHash || !constantTimeEqual(hash, l.callbackHash) || l.phase === "stopping") return { stop: true };
    if (input.probe) return l.phase === "booting" || l.phase === "creating" ? { probe: true } : {};
    if (input.health || input.unhealthy) {
      if (!l.health && (!input.health || !healthy(input.health, l.offer))) {
        this.#stop(l, "failed", "The GPU didn't pass its hardware or network check.", true);
        await this.#arm(now());
        return { stop: true };
      }
      if (!l.health) {
        this.#update(id, { health: input.health, lastSeen: now() });
        await this.#arm(now());
      }
      return {};
    }
    if (l.phase !== "running" || (l.fundedUntil ?? 0) <= now()) return {};
    if (now() - (l.lastSeen ?? 0) > 30_000) this.#update(id, { lastSeen: now() });
    let pending = this.#kv.get<Operation>(`op:${id}`);
    if (pending?.op && input.operationId === pending.id && input.result) {
      this.#kv.put<Operation>(`op:${id}`, { id: pending.id, result: operationResult(input.result) });
      return {};
    }
    if (!pending?.op) {
      if (this.#wake.has(id)) return {};
      const ready = new Promise<void>((resolve) => this.#wake.set(id, resolve));
      await Promise.race([ready, scheduler.wait(9_000)]);
      this.#wake.delete(id);
      l = this.#get(id);
      if (!l || l.callbackHash !== hash || l.phase !== "running") return { stop: true };
      if ((l.fundedUntil ?? 0) <= now()) return {};
      pending = this.#kv.get<Operation>(`op:${id}`);
    }
    if (!pending?.op) return {};
    const { conversationId: _conversation, threadId: _thread, leaseId: _lease, ...op } = pending.op;
    return { operationId: pending.id, op };
  }
  #stop(l: Lease, reason: string, message: string, retry = false) {
    this.#update(l.id, { phase: "stopping", stoppedAt: l.stoppedAt ?? now(), reason, message, retry });
    this.#wake.get(l.id)?.();
  }

  async #start(l: Lease) {
    const provider = providers(this.env)[l.offer.provider];
    const config = settings(this.env);
    if (!provider || !config) return this.#stop(l, "failed", "The GPU provider is unavailable.");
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
    const token = mintWebhookToken();
    const callbackHash = await sha256Hex(token);
    if (this.#get(l.id)?.phase !== "reserving") return;
    if (hold.fundedUntil <= now()) return this.#stop(l, "balance", "Not enough usage left to start the GPU.");
    this.#update(l.id, { phase: "creating", callbackHash, fundedUntil: hold.fundedUntil, started: now() });
    // Never repeat a POST if the response or the Durable Object was lost.
    await this.ctx.storage.sync();
    let machine;
    try {
      machine = await provider.create(l.attempt, l.offer, bootstrap(config.callback, l.id, token));
    } catch (error) {
      // Provider adapters use sanitized errors; never include request data.
      console.error(
        "gpu_create_failed",
        l.attempt,
        error instanceof Error ? error.message.slice(0, 150) : "allocation failed",
      );
      if (this.#get(l.id)?.phase === "creating")
        this.#stop(l, "failed", "GPU allocation failed or the quote changed.", true);
      return;
    }
    const current = this.#get(l.id)!;
    this.#update(l.id, { instance: machine.id, ...(current.phase === "creating" ? { phase: "booting" } : {}) });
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
      const cap = l.capCents && seconds(l) >= Math.floor((l.capCents * 3600) / l.centsPerHour);
      this.#stop(current, cap ? "cap" : "balance", cap ? "The GPU reached its spending cap." : receipt.message);
      return;
    }
    this.#update(l.id, { fundedUntil: receipt.fundedUntil });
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
    if (l.phase === "booting") {
      if (l.health) {
        l = this.#update(l.id, {
          phase: "running",
          accepted: true,
          meterAt: now(),
          remindAt: l.started! + settings(this.env)!.reminderMs,
        });
      } else if (now() - l.started! >= GPU_GUARDS.bootMs) {
        return this.#stop(l, "failed", "The GPU did not come online.", true);
      }
    }
    if (!l.meterAt || l.meterAt <= now() || l.fundedUntil! <= now() || (l.remindAt && l.remindAt <= now())) {
      await this.#meter(l);
      l = this.#get(l.id)!;
      if (l.phase === "stopping") return;
    }
    if (l.remindAt && now() >= l.remindAt) await this.#remind(l);
    if ((l.inspectAt ?? 0) <= now()) {
      this.#update(l.id, { inspectAt: now() + (l.health ? 60_000 : 15_000) });
      const machine = await provider.get(l.attempt, l.instance!);
      const latest = this.#get(l.id)!;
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
      if (l.instance) await provider.destroy(l.attempt, l.instance);
      const matches = await provider.list(l.attempt);
      for (const machine of matches) await provider.destroy(l.attempt, machine.id);
      if (matches.length && (await provider.list(l.attempt)).length) throw new Error("GPU termination pending");
      if (!l.instance)
        this.#kv.put<Uncertain>(`uncertain:${l.attempt}`, {
          provider: l.offer.provider,
          checkAt: now() + 15_000,
          expires: now() + GPU_GUARDS.retentionMs,
        });
      this.#update(l.id, { verified: true });
    }
    const receipt = await this.#owner(l).settleGpu({
      leaseId: l.attempt,
      seconds: seconds(l),
      startedAt: l.started,
      final: true,
      providerSeconds: l.started ? Math.max(0, Math.ceil((now() - l.started) / 1000)) : 0,
    });
    this.#kv.delete(`op:${l.id}`);
    l = this.#update(l.id, { charged: receipt.chargedMicroCents, verified: true, callbackHash: undefined });
    if (l.retry && !l.health && l.previous.length < GPU_GUARDS.maxReplacements) {
      const { offers } = await catalog(this.env, l.offer.needs);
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
    for (const [key, l] of this.#kv.list<Lease>({ prefix: "closed:" })) {
      if (now() - l.stoppedAt! > GPU_GUARDS.retentionMs) {
        this.#kv.delete(`request:${l.owner}:${l.requestId}`);
        this.#kv.delete(key);
      }
    }
    await this.#reconcile(true);
  }

  async #reconcile(backup = false) {
    const adapters = providers(this.env);
    for (const [key, data] of this.#kv.list<Uncertain>({ prefix: "uncertain:" })) {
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
