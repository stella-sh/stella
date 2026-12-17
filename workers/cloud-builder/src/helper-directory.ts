import type { PiThreadStart } from "./cloud-agent-dispatch.js";
import { conversationName, helperHostName, sameHost, type HelperHost } from "./helper-host-name.js";
import { releasingStub } from "./rpc-release.js";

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
    const { threadId, turnId } = input.attempt;
    assertHostOwner(address, input);
    if (address.conversationId !== input.conversationId ||
      !this.ctx.id.equals(this.sessions.idFromName(helperHostName(address)))) {
      throw new Error("Incorrect helper host.");
    }
    await this.ctx.blockConcurrencyWhile(async () => {
      const storage = this.ctx.storage;
      const bound = this.binding;
      if (this.closed || (bound && !sameHost(address, bound))) throw new Error("Helper host is closed.");
      if (!storage.kv.get(MEMBER + threadId)) {
        if (!(await this.root(address).confirmHelperHost(address, threadId))) throw new Error("Stale helper route.");
        if (!bound) storage.kv.put(HOST_BINDING, address);
        storage.kv.put(MEMBER + threadId, true);
      }
      // Replays use the same turn id and the same durable threadAttempt key, never a second prompt.
      await this.arm(1);
      storage.kv.put(INBOX + turnId, { address, input } satisfies Start);
    });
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
    await this.arm(1);
    if (this.closed) throw new Error("Conversation is being erased.");
    this.ctx.storage.kv.put(PENDING + input.attempt.turnId, { address, input } satisfies Start);
  }

  async drain(start: (input: PiThreadStart) => Promise<void>): Promise<void> {
    if (this.closed) return;
    const local = this.binding;
    const prefix = local ? INBOX : PENDING;
    const page = [...this.ctx.storage.kv.list<Start>({ prefix, limit: BATCH })];
    if (!page.length) return;
    await this.arm(RETRY_MS);
    const results = await Promise.allSettled(page.map(async ([key, { address, input }]) => {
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
    if (page.length === BATCH && results.some(r => r.status === "fulfilled")) await this.arm(1);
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