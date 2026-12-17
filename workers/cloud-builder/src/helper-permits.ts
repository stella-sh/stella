import { HELPER_MODEL_PERMITS } from "./cloud-harness-settings.js";
import { type HelperDirectory } from "./helper-directory.js";
import { sameHost, type HelperHost } from "./helper-host-name.js";

const PREFIX = "permits:";
const ORDER = PREFIX + "order:";
const TOKEN = PREFIX + "ticket:";
const HELD = PREFIX + "held:";
const NEXT = PREFIX + "next";
const PROBE_MS = 30_000;
const RETRY_MS = 2_000;

type Ticket = { id: string; host?: HelperHost };
type Held = Ticket & { checkAt: number };
type Waiting = { resolve: (release: () => void) => void; reject: (error: unknown) => void; signal: AbortSignal; abort: () => void };

// The conversation alone issues permits. The holder lives only as long as the
// actual model operation, but its ticket survives a restart of the issuer. A
// timeout means "ask again", never "give its place to somebody else".
export class HelperPermits {
  private readonly waiting = new Map<string, Waiting>();
  private readonly live = new Set<string>();
  private readonly releasing = new Set<string>();

  constructor(private readonly ctx: DurableObjectState, private readonly directory: HelperDirectory) {}

  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.directory.closed) throw new Error("The conversation is closing.");
    const host = this.directory.binding;
    const id = crypto.randomUUID();
    return await new Promise<() => void>((resolve, reject) => {
      const abort = () => {
        this.waiting.delete(id);
        this.retire(id);
        reject(signal.reason);
      };
      this.waiting.set(id, { resolve, reject, signal, abort });
      signal.addEventListener("abort", abort, { once: true });
      const submit = async () => {
        // Keep the same key across a lost reply. An old grant can never wake a
        // different generation, even if the object has already started again.
        while (this.waiting.has(id) && !this.directory.closed) {
          try {
            const began = performance.now();
            const held = host ? await this.directory.root(host).claimHelperPermit(host, id) : await this.claim({ id });
            if (host) console.info(JSON.stringify({ event: "helper_permit_claim", immediate: held, ms: performance.now() - began }));
            if (held && !this.grant(id)) this.retire(id);
            return;
          } catch {
            await scheduler.wait(RETRY_MS);
          }
        }
        if (this.waiting.delete(id)) {
          signal.removeEventListener("abort", abort);
          reject(new Error("The conversation is closing."));
        }
      };
      void submit();
    });
  }

  grant(id: string): boolean {
    if (this.live.has(id)) return true;
    const waiter = this.waiting.get(id);
    if (!waiter || this.directory.closed) return false;
    this.waiting.delete(id);
    waiter.signal.removeEventListener("abort", waiter.abort);
    this.live.add(id);
    waiter.resolve(() => {
      if (this.live.delete(id)) this.retire(id);
    });
    return true;
  }

  private retire(id: string): void {
    if (this.releasing.has(id)) return;
    this.releasing.add(id);
    const host = this.directory.binding;
    this.ctx.waitUntil((async () => {
      try {
        if (this.directory.closed) return;
        if (host) await this.directory.root(host).returnHelperPermit(host, id);
        else await this.release({ id });
      } catch {
        // The issuer also probes every persisted holder. With this token gone
        // grant() returns false, which completes an interrupted return.
      } finally {
        this.releasing.delete(id);
      }
    })());
  }

  private assertIssuer(ticket: Ticket): void {
    if (this.directory.closed || this.directory.binding || (ticket.host && !this.directory.confirms(ticket.host))) {
      throw new Error("Stale permit request.");
    }
  }

  private matches(ticket: Ticket, row: Ticket): boolean {
    return ticket.id === row.id && (ticket.host ? !!row.host && sameHost(ticket.host, row.host) : !row.host);
  }

  private holders(): Held[] {
    return [...this.ctx.storage.kv.list<Held>({ prefix: HELD, limit: HELPER_MODEL_PERMITS })].map(([, row]) => row);
  }

  async claim(ticket: Ticket): Promise<boolean> {
    await this.directory.arm(PROBE_MS);
    this.assertIssuer(ticket);
    const kv = this.ctx.storage.kv;
    const row = kv.get<Held>(HELD + ticket.id);
    if (row) return this.matches(ticket, row);
    if (kv.get(TOKEN + ticket.id)) return false;
    if (this.holders().length < HELPER_MODEL_PERMITS && ![...kv.list({ prefix: ORDER, limit: 1 })].length) {
      kv.put(HELD + ticket.id, { ...ticket, checkAt: Date.now() + PROBE_MS });
      return true;
    }
    this.ctx.storage.transactionSync(() => {
      const next = (kv.get<number>(NEXT) ?? 0) + 1;
      const key = ORDER + String(next).padStart(16, "0");
      kv.put(NEXT, next);
      kv.put(key, ticket);
      kv.put(TOKEN + ticket.id, key);
    });
    return false;
  }

  async release(ticket: Ticket): Promise<void> {
    this.assertIssuer(ticket);
    const kv = this.ctx.storage.kv;
    const key = kv.get<string>(TOKEN + ticket.id);
    const row = kv.get<Ticket>(key ?? HELD + ticket.id);
    if (!row || !this.matches(ticket, row)) return;
    this.ctx.storage.transactionSync(() => {
      kv.delete(key ?? HELD + ticket.id);
      if (key) kv.delete(TOKEN + ticket.id);
    });
    await this.pump();
  }

  private async offer(ticket: Ticket): Promise<void> {
    let accepted: boolean;
    try {
      accepted = ticket.host
        ? await this.directory.stub(ticket.host).offerHelperPermit(ticket.host, ticket.id)
        : this.grant(ticket.id);
    } catch {
      // No acknowledgement is not permission to reuse a place.
      if (this.directory.closed) return;
      const kv = this.ctx.storage.kv;
      if (kv.get(HELD + ticket.id)) kv.put(HELD + ticket.id, { ...ticket, checkAt: Date.now() + RETRY_MS });
      await this.directory.arm(RETRY_MS);
      return;
    }
    if (!accepted && !this.directory.closed) await this.release(ticket);
  }

  private async pump(): Promise<void> {
    const room = HELPER_MODEL_PERMITS - this.holders().length;
    if (room <= 0 || this.directory.closed) return;
    const kv = this.ctx.storage.kv;
    const page = [...kv.list<Ticket>({ prefix: ORDER, limit: room })];
    if (!page.length) return;
    this.ctx.storage.transactionSync(() => {
      for (const [key, ticket] of page) {
        kv.delete(key);
        kv.delete(TOKEN + ticket.id);
        kv.put(HELD + ticket.id, { ...ticket, checkAt: Date.now() + PROBE_MS });
      }
    });
    // Do not hold the caller open while the next host begins a model operation.
    for (const [, ticket] of page) this.ctx.waitUntil(this.offer(ticket));
    await this.directory.arm(PROBE_MS);
  }

  get pending(): boolean {
    const kv = this.ctx.storage.kv;
    return [HELD, ORDER].some(prefix => [...kv.list({ prefix, limit: 1 })].length > 0);
  }

  async reconcile(): Promise<void> {
    if (this.directory.binding || this.directory.closed || !HELPER_MODEL_PERMITS) return;
    const holders = this.holders();
    const now = Date.now();
    const kv = this.ctx.storage.kv;
    const due = holders.filter(row => row.checkAt <= now);
    for (const row of due) kv.put(HELD + row.id, { ...row, checkAt: now + PROBE_MS });
    if (holders.length) await this.directory.arm(Math.min(...holders.map(row => row.checkAt > now ? row.checkAt - now : PROBE_MS)));
    await Promise.all(due.map(row => this.offer(row)));
    await this.pump();
  }
}