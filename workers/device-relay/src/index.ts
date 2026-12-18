import { DurableObject } from "cloudflare:workers";
import { cost, month, monthlyLimit, refusing, roomLimit } from "./limits";
import { Porter } from "./porter";
import { KEY_BYTES, ROOM_DATA, ROOM_FRAME, ROOM_JOIN, Frame, Health, PROTOCOL } from "./protocol";

/**
 * The relay paired devices meet on, speaking iroh's relay protocol (iroh-relay-v2 over a websocket), so
 * every Stella build that takes a relay URL can use it unchanged. A computer's relay URL carries its own
 * room, `https://relay.…/<room>/`; the phone gets that URL from the computer and joins the same room.
 *
 * A device's websocket ends at the Cloudflare location nearest to it (`Porter`), which proves who it is,
 * answers its keep-alives, and bundles its packets. The room passes whole bundles from one porter to the
 * other: a room handles a few thousand messages a second whatever their size, and is billed by the message.
 * Packets are end-to-end encrypted between the devices: nothing here reads more than who a packet is for.
 */
const ROOM = /^\/([a-z0-9]{20,64})\/(relay|ping)$/;

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const room = ROOM.exec(pathname);
    if (pathname !== "/ping" && !room) return new Response(null, { status: 404 });
    const { success } = await env.PER_ADDRESS.limit({ key: request.headers.get("cf-connecting-ip") ?? "" });
    if (!success) return new Response(null, { status: 429 });
    if ((env.PAUSED as string) === "1" || (await refusing(env, room?.[1]))) return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
    if (!room || room[2] === "ping") return new Response(null, { headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((name) => name.trim());
    if (!offered.includes(PROTOCOL)) return new Response(null, { status: 400 });
    const { 0: client, 1: server } = new WebSocketPair();
    new Porter(server, env.ROOMS.getByName(room[1]!), room[1]!);
    return new Response(null, { status: 101, webSocket: client, headers: { "sec-websocket-protocol": PROTOCOL } });
  },
} satisfies ExportedHandler<Env>;

const MAX_SOCKETS = 64;
/** A room adds its traffic to the meter this soon after it, or at once past this much. */
const REPORT_MS = 10_000;
const REPORT_BYTES = 64 * 1024 ** 2;
/** How long a room stays awake after its last message, as Cloudflare bills it. */
const AWAKE_AFTER_MS = 10_000;
export const FULL = 4507;
const JOIN_MS = 15_000;

/** What a porter's socket keeps while the room sleeps. `key` is set once its device has proved it holds it. */
type Saved = { at: number; key?: Uint8Array };
type Member = { ws: WebSocket; at: number; key: Uint8Array };

const send = (ws: WebSocket, bytes: ArrayBuffer | Uint8Array) => {
  try {
    ws.send(bytes);
  } catch {
    // Closing; webSocketClose tells the others.
  }
};

const roomFrame = (type: Frame, payload: Uint8Array | number[]) => {
  const bytes = new Uint8Array(2 + payload.length);
  bytes[0] = ROOM_FRAME;
  bytes[1] = type;
  bytes.set(payload, 2);
  return bytes;
};

/** Reached only through this worker's own porters, so a key a porter names is a key its device proved. */
export class Room extends DurableObject<Env> {
  /** Oldest first: the newest one of a key is the one packets go to. */
  private members: Member[] = [];
  private unreported = { messages: 0, awakeMs: 0, bytes: 0 };
  private lastMessage = 0;
  private reporting: ReturnType<typeof setTimeout> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    for (const ws of ctx.getWebSockets()) {
      const { at, key } = ws.deserializeAttachment() as Saved;
      if (key) this.members.push({ ws, at, key });
    }
    this.members.sort((a, b) => a.at - b.at);
  }

  override async fetch(): Promise<Response> {
    const now = Date.now();
    const open = this.ctx.getWebSockets();
    for (const ws of open) {
      const { at, key } = ws.deserializeAttachment() as Saved;
      if (!key && now - at > JOIN_MS) ws.close(1008, "never joined");
    }
    if (this.full()) return new Response(null, { status: 507 });
    if (open.length >= MAX_SOCKETS) return new Response(null, { status: 429 });
    const { 0: porter, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ at: now } satisfies Saved);
    return new Response(null, { status: 101, webSocket: porter });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message === "string" || message.byteLength < 1 + KEY_BYTES) return;
    const bytes = new Uint8Array(message);
    if (bytes[0] === ROOM_DATA) {
      const to = this.active(bytes, 1);
      if (!to) return;
      send(to.ws, message);
      this.count(message.byteLength);
      if (this.unreported.bytes >= REPORT_BYTES) void this.report();
      else this.reporting ??= setTimeout(() => void this.report(), REPORT_MS);
    } else if (bytes[0] === ROOM_JOIN) {
      this.count(0);
      this.join(ws, bytes.slice(1, 1 + KEY_BYTES));
    }
  }

  override async webSocketClose(ws: WebSocket) {
    this.leave(ws);
  }

  override async webSocketError(ws: WebSocket) {
    this.leave(ws);
  }

  /** Whether this room is past its monthly limit, or shut by the month's. */
  full(): boolean {
    return this.ctx.storage.kv.get(`full:${month()}`) === true;
  }

  private count(bytes: number) {
    const now = Date.now();
    this.unreported.messages++;
    this.unreported.awakeMs += Math.min(now - this.lastMessage, AWAKE_AFTER_MS);
    this.unreported.bytes += bytes;
    this.lastMessage = now;
  }

  /** Adds what this room's traffic cost to its month and to the month's meter; past either limit, the room shuts until the 1st. */
  private async report() {
    if (this.reporting !== null) clearTimeout(this.reporting);
    this.reporting = null;
    const { messages, awakeMs, bytes } = this.unreported;
    this.unreported = { messages: 0, awakeMs: 0, bytes: 0 };
    if (messages === 0) return;
    const spent = cost(messages, awakeMs, bytes);
    const { kv } = this.ctx.storage;
    const now = month();
    const mine = (kv.get<number>(`spent:${now}`) ?? 0) + spent;
    kv.put(`spent:${now}`, mine);
    const everyone = await this.env.METER.getByName(now)
      .add(spent)
      .catch(() => 0);
    if (mine < roomLimit(this.env) && everyone < monthlyLimit(this.env)) return;
    kv.put(`full:${now}`, true);
    for (const ws of this.ctx.getWebSockets()) ws.close(FULL, "monthly limit");
  }

  private active(bytes: Uint8Array, at: number): Member | undefined {
    next: for (let m = this.members.length - 1; m >= 0; m--) {
      const { key } = this.members[m]!;
      for (let i = 0; i < KEY_BYTES; i++) if (key[i] !== bytes[at + i]) continue next;
      return this.members[m];
    }
    return undefined;
  }

  private join(ws: WebSocket, key: Uint8Array) {
    if (this.members.some((member) => member.ws === ws)) return;
    const { at } = ws.deserializeAttachment() as Saved;
    const before = this.active(key, 0);
    ws.serializeAttachment({ at, key } satisfies Saved);
    this.members.push({ ws, at, key });
    if (before) send(before.ws, roomFrame(Frame.Status, [Health.SameEndpointIdConnected]));
    send(ws, roomFrame(Frame.ServerConfirmsAuth, []));
  }

  private leave(ws: WebSocket) {
    const at = this.members.findIndex((member) => member.ws === ws);
    if (at < 0) return;
    const member = this.members[at]!;
    const wasActive = this.active(member.key, 0) === member;
    this.members.splice(at, 1);
    if (this.members.length === 0) void this.report();
    if (!wasActive) return;
    const next = this.active(member.key, 0);
    if (next) return send(next.ws, roomFrame(Frame.Status, [Health.Healthy]));
    for (const other of this.members) send(other.ws, roomFrame(Frame.EndpointGone, member.key));
  }
}

/** The month's spending across every room, in millionths of a dollar; one per month, so it starts again on the 1st. */
export class Meter extends DurableObject<Env> {
  add(spent: number): number {
    const total = (this.ctx.storage.kv.get<number>("spent") ?? 0) + spent;
    this.ctx.storage.kv.put("spent", total);
    return total;
  }

  full(): boolean {
    return (this.ctx.storage.kv.get<number>("spent") ?? 0) >= monthlyLimit(this.env);
  }
}
