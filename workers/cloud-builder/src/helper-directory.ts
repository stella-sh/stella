import { withTimeout } from "./owner-gate/support.js";
import { piThreadKey } from "./orchestrator/constants.js";
import type { PiThreadRecord } from "./orchestrator/types.js";
import type { PiThreadStart } from "./cloud-agent-dispatch.js";
import { conversationName, helperHostName, sameHost, type HelperHost } from "./helper-host-name.js";
import { releasingStub } from "./rpc-release.js";

// Both the host inbox and the ordinary single-object path reserve the same
// attempt. A stop between receipt and alarm execution marks this row pausing.
export function registerPiThread(storage: DurableObjectStorage, input: PiThreadStart) {
  const { attempt } = input;
  const key = piThreadKey(attempt.threadId);
  let record: PiThreadRecord = storage.kv.get<PiThreadRecord>(key) ?? {
    ownerId: input.ownerId,
    ownerGeneration: input.ownerGeneration,
    threadId: attempt.threadId,
    description: attempt.description,
    execution: input.execution,
    ...(attempt.originDeviceId ? { originDeviceId: attempt.originDeviceId } : {}),
    attempts: [],
    settledThrough: 0,
  };
  if (record.ownerId !== input.ownerId || record.ownerGeneration !== input.ownerGeneration) throw new Error("Stale helper owner.");
  if (attempt.attemptGeneration <= record.settledThrough) return;
  let open = record.attempts.find(entry => entry.attemptGeneration === attempt.attemptGeneration);
  if (open && open.turnId !== attempt.turnId) throw new Error("Helper attempt already reserved.");
  if (!open) {
    open = { turnId: attempt.turnId, attemptGeneration: attempt.attemptGeneration };
    record = { ...record, attempts: [...record.attempts, open] };
    storage.kv.put(key, record);
  }
  return { record, open };
}

const deliveryKey = (prefix: string, id: string, generation: number) =>
  prefix + id + ":" + String(generation).padStart(16, "0");
type Sessions = Cloudflare.Env["ORCHESTRATOR_SESSIONS"];
export const HOST_BINDING = "helpers:binding";
export const HELPER_HOST_SIZE = 16;
const CLOSED = "helpers:closed";
const MANIFEST = "helpers:manifest:";
const ROUTE = "helpers:route:";
const PENDING = "helpers:out:";
const INBOX = "helpers:in:";
const MEMBER = "helpers:member:";
const RETRY_MS = 2000;
const BATCH = 16;

interface Start {
  address: HelperHost;
  input: PiThreadStart;
}

type Identity = Pick<HelperHost, "ownerId" | "ownerGeneration">;
export function assertHostOwner(address: HelperHost, identity: Identity): void {
  if (address.ownerId !== identity.ownerId || address.ownerGeneration !== identity.ownerGeneration) {
    throw new Error("Helper owner generation changed.");
  }
}

export const manifestKey = (serial: number) => MANIFEST + serial;
export const routeKey = (threadId: string) => ROUTE + threadId;

// The conversation owns an indexed route per helper and one small manifest row per host.
// Neither lookup scans history. Lack of a route is the legacy, local placement.
export class HelperDirectory {
  constructor(private readonly ctx: DurableObjectState, private readonly sessions: Sessions) {}

  get binding(): HelperHost | undefined {
    return this.ctx.storage.kv.get<HelperHost>(HOST_BINDING);
  }

  get closed(): boolean {
    return this.ctx.storage.kv.get(CLOSED) !== undefined;
  }

  host(serial: number): HelperHost | undefined {
    return this.ctx.storage.kv.get<HelperHost>(manifestKey(serial));
  }

  route(threadId: string, owner?: Identity): HelperHost | undefined {
    const serial = this.ctx.storage.kv.get<number>(routeKey(threadId));
    if (serial === undefined) return undefined;
    const address = this.host(serial);
    if (!address || this.closed) throw new Error("Helper host is retiring.");
    if (owner) assertHostOwner(address, owner);
    return address;
  }

  confirms(address: HelperHost, threadId?: string): boolean {
    if (this.closed || this.binding) return false;
    const row = threadId ? this.route(threadId) : this.host(address.serial);
    return !!row && sameHost(row, address);
  }

  stub(address: HelperHost) {
    return releasingStub(this.sessions.getByName(helperHostName(address)));
  }

  root(address: HelperHost) {
    return releasingStub(this.sessions.getByName(conversationName(address.conversationId)));
  }

  // A message in flight when erase starts cannot recreate an erased host. Validate even
  // the first command for each thread against the still-live manifest, with the host
  // input gate closed. The root never waits on this call under its own input gate.
  async receive(address: HelperHost, input: PiThreadStart): Promise<void> {
    const { threadId, attemptGeneration } = input.attempt;
    assertHostOwner(address, input);
    if (address.conversationId !== input.conversationId ||
      !this.ctx.id.equals(this.sessions.idFromName(helperHostName(address)))) {
      throw new Error("Incorrect helper host.");
    }
    // A stale envelope is an ordinary refusal, not an exception through
    // blockConcurrencyWhile (which would reset every sibling on the host).
    const accepted = await this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.ctx.storage;
      const bound = this.binding;
      if (this.closed || (bound && !sameHost(address, bound))) return false;
      if (!storage.kv.get(MEMBER + threadId)) {
        // The platform kills the whole object if its input gate is held
        // for 30 s. A late answer is harmless: only this block enrolls.
        const confirmed = await withTimeout(
          this.root(address).confirmHelperHost(address, threadId), 5_000, "Helper route confirmation timed out.",
        ).catch(() => false);
        if (!confirmed) return false;
        if (!bound) storage.kv.put(HOST_BINDING, address);
        storage.kv.put(MEMBER + threadId, true);
      }
      // Replays use the same turn id and the same durable threadAttempt key, never a second prompt.
      await this.arm(1);
      storage.transactionSync(() => {
        const reserved = registerPiThread(storage, input);
        if (reserved && !reserved.open.handedOff) {
          storage.kv.put(deliveryKey(INBOX, threadId, attemptGeneration), { address, input } satisfies Start);
        }
      });
      return true;
    });
    if (!accepted) throw new Error("Stale or unavailable helper route.");
  }

  check(address: HelperHost, identity: Identity, threadId?: string): void {
    const binding = this.binding;
    if (!binding || this.closed || !sameHost(address, binding) || (threadId && !this.ctx.storage.kv.get(MEMBER + threadId))) {
      throw new Error("Unknown helper route.");
    }
    assertHostOwner(binding, identity);
  }

  async arm(delay: number): Promise<void> {
    const at = Date.now() + delay;
    const current = await this.ctx.storage.getAlarm();
    if (current == null || current > at) await this.ctx.storage.setAlarm(at);
  }

  async send(address: HelperHost, input: PiThreadStart): Promise<void> {
    assertHostOwner(address, input);
    if (!this.confirms(address, input.attempt.threadId)) throw new Error("Stale helper route.");
    const { threadId, attemptGeneration } = input.attempt;
    this.ctx.storage.kv.put(deliveryKey(PENDING, threadId, attemptGeneration), { address, input } satisfies Start);
    await this.arm(1);
  }

  pending(thread: string, generation: number): Start | undefined {
    return this.ctx.storage.kv.get<Start>(deliveryKey(PENDING, thread, generation));
  }

  get pendingDelivery(): boolean {
    const prefix = this.binding ? INBOX : PENDING;
    return [...this.ctx.storage.kv.list({ prefix, limit: 1 })].length > 0;
  }

  async rearm(): Promise<void> {
    if (!this.closed && this.pendingDelivery) await this.arm(RETRY_MS);
  }

  async drain(start: (input: PiThreadStart) => Promise<void>): Promise<void> {
    if (this.closed) return;
    const local = this.binding;
    const prefix = local ? INBOX : PENDING;
    const page = [...this.ctx.storage.kv.list<Start>({ prefix, limit: BATCH })];
    if (!page.length) return;
    await this.arm(RETRY_MS);
    const threads = new Set<string>();
    const unique = page.filter(([, {input}]) => {
      if (threads.has(input.attempt.threadId)) return false;
      threads.add(input.attempt.threadId);
      return true;
    });
    const results = await Promise.allSettled(unique.map(async ([key, { address, input }]) => {
      if (this.closed) return;
      if (local) {
        this.check(address, input, input.attempt.threadId);
        await start(input);
      } else {
        if (!this.confirms(address, input.attempt.threadId)) return;
        await this.stub(address).receiveHelperStart(address, input);
      }
      this.ctx.storage.kv.delete(key);
    }));
    for (const r of results) if (r.status === "rejected") {
      console.warn(JSON.stringify({ event: "helper_start_deferred", local: !!local, error: String(r.reason).slice(0, 200) }));
    }
    if ((page.length === BATCH || unique.length !== page.length) && results.some(r => r.status === "fulfilled")) await this.arm(1);
  }

  async scrubPage(scope: string, body: Record<string, unknown>): Promise<boolean> {
    if (this.binding) return true;
    const kv = this.ctx.storage.kv;
    const cursor = "helpers:scrub:" + scope;
    const startAfter = kv.get<string>(cursor);
    const page = [...kv.list<HelperHost>({ prefix: MANIFEST, limit: BATCH, ...(startAfter ? { startAfter } : {}) })];
    for (const [key, host] of page) {
      if (!await this.stub(host).scrubHostedThreads(host, body)) return false;
      kv.put(cursor, key);
    }
    return page.length < BATCH;
  }

  finishScrub(scope: string): void {
    this.ctx.storage.kv.delete("helpers:scrub:" + scope);
  }

  // Keep the root and every unacknowledged manifest entry through retries. An
  // acknowledgement is sent only after the host has quiesced and deleted all state.
  async erasePage(): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    kv.put(CLOSED, true);
    const page = [...kv.list<HelperHost>({ prefix: MANIFEST, limit: BATCH })];
    for (let i = 0; i < page.length; i += 4) {
      await Promise.all(page.slice(i, i + 4).map(async ([key, address]) => {
        const done = await this.stub(address).eraseHelperHost(address).catch(() => false);
        if (done) kv.delete(key);
      }));
    }
    return [...kv.list({ prefix: MANIFEST, limit: 1 })].length === 0;
  }

  seal(): void {
    this.ctx.storage.kv.put(CLOSED, true);
  }
}