import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { HeldSocketEvent, HeldSocketOp } from "@stella/contracts/protocol/runtime-client";
import type {
  HeldPlacementSocket,
  PlacementSocketHolder,
} from "./execution-placement-bridge.js";
import { forkDelayed, type HostTimerHandle } from "./effect-runtime.js";

const EARLY_EVENT_LIMIT = 512;
const ORPHAN_GRACE_MS = 15_000;

class HeldSocket extends EventEmitter implements HeldPlacementSocket {
  readyState: number;

  constructor(
    readonly heldId: string,
    initialState: number,
    private readonly registry: HeldPresenceSockets,
  ) {
    super();
    this.readyState = initialState;
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("The held presence socket is not open.");
    this.registry.op({ op: "send", id: this.heldId, data });
  }

  close(code?: number, reason?: string): void {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this.registry.op({
      op: "close",
      id: this.heldId,
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  terminate(): void {
    this.close(4001, "terminated");
    this.receive({ id: this.heldId, kind: "close", code: 1006, reason: "terminated" });
  }

  receive(event: HeldSocketEvent): void {
    switch (event.kind) {
      case "open":
        if (this.readyState === 0) this.readyState = 1;
        this.emit("open");
        return;
      case "message":
        this.emit("message", event.data);
        return;
      case "error":
        this.emit("error", new Error(event.message));
        return;
      case "close":
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.registry.forget(this.heldId);
        this.emit("close", event.code, event.reason);
        return;
    }
  }
}

export class HeldPresenceSockets implements PlacementSocketHolder {
  private readonly sockets = new Map<string, HeldSocket>();
  private readonly early = new Map<string, HeldSocketEvent[]>();
  private orphanTimer: HostTimerHandle | null = null;
  onHolderChanged: ((hostHolds: boolean) => void) | null = null;

  constructor(
    private readonly hostOp: (op: HeldSocketOp) => Promise<unknown>,
    private hostHolds: boolean,
  ) {}

  create(url: string, protocols: string[]): HeldPlacementSocket | null {
    if (!this.hostHolds) return null;
    const id = randomUUID();
    const socket = new HeldSocket(id, 0, this);
    this.sockets.set(id, socket);
    this.op({ op: "open", id, url, protocols });
    return socket;
  }

  adopt(id: string): HeldPlacementSocket | null {
    if (!this.hostHolds) return null;
    if (this.sockets.has(id)) return this.sockets.get(id)!;
    const socket = new HeldSocket(id, 1, this);
    this.sockets.set(id, socket);
    const early = this.early.get(id);
    this.early.delete(id);
    if (early?.length) {
      queueMicrotask(() => {
        for (const event of early) socket.receive(event);
      });
    }
    return socket;
  }

  get size(): number {
    return this.sockets.size;
  }

  op(op: HeldSocketOp): void {
    void this.hostOp(op).catch((error: unknown) => {
      const socket = this.sockets.get(op.id);
      if (!socket) return;
      socket.receive({
        id: op.id,
        kind: "close",
        code: 1006,
        reason: error instanceof Error ? error.message.slice(0, 120) : "host_unavailable",
      });
    });
  }

  discard(id: string, reason: string): void {
    this.early.delete(id);
    const socket = this.sockets.get(id);
    if (socket) {
      socket.close(4003, reason);
      return;
    }
    void this.hostOp({ op: "close", id, code: 4003, reason }).catch(() => undefined);
  }

  forget(id: string): void {
    this.sockets.delete(id);
  }

  receive(events: readonly HeldSocketEvent[]): void {
    for (const event of events) {
      const socket = this.sockets.get(event.id);
      if (socket) {
        socket.receive(event);
        continue;
      }
      const queue = this.early.get(event.id) ?? [];
      if (queue.length < EARLY_EVENT_LIMIT) queue.push(event);
      this.early.set(event.id, queue);
    }
  }

  noteClientsChanged(clients: { count: number; held: readonly string[] | null; holdsPresence?: boolean }): void {
    this.orphanTimer?.cancel();
    this.orphanTimer = null;
    if (clients.count > 0 && clients.holdsPresence !== undefined && clients.holdsPresence !== this.hostHolds) {
      this.hostHolds = clients.holdsPresence;
      if (!this.hostHolds) this.early.clear();
      this.onHolderChanged?.(this.hostHolds);
    }
    if (clients.count === 0) {
      this.orphanTimer = forkDelayed(ORPHAN_GRACE_MS, () => {
        this.orphanTimer = null;
        this.closeAll("host_gone");
      });
      return;
    }
    const held = new Set(clients.held ?? []);
    for (const socket of [...this.sockets.values()]) {
      if (!held.has(socket.heldId) && socket.readyState === 1) {
        socket.receive({ id: socket.heldId, kind: "close", code: 1006, reason: "host_replaced" });
      }
    }
  }

  closeAll(reason: string): void {
    for (const socket of [...this.sockets.values()]) {
      socket.receive({ id: socket.heldId, kind: "close", code: 1006, reason });
    }
    this.early.clear();
  }
}
