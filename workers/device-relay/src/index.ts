import { DurableObject } from "cloudflare:workers";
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
    if ((env.PAUSED as string) === "1") return new Response(null, { status: 503 });
    if (!room || room[2] === "ping") return new Response(null, { headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((name) => name.trim());
    if (!offered.includes(PROTOCOL)) return new Response(null, { status: 400 });
    const { 0: client, 1: server } = new WebSocketPair();
    new Porter(server, env.ROOMS.getByName(room[1]!));
    return new Response(null, { status: 101, webSocket: client, headers: { "sec-websocket-protocol": PROTOCOL } });
  },
} satisfies ExportedHandler<Env>;

const MAX_SOCKETS = 64;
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
      if (to) send(to.ws, message);
    } else if (bytes[0] === ROOM_JOIN) {
      this.join(ws, bytes.slice(1, 1 + KEY_BYTES));
    }
  }

  override async webSocketClose(ws: WebSocket) {
    this.leave(ws);
  }

  override async webSocketError(ws: WebSocket) {
    this.leave(ws);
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
    if (!wasActive) return;
    const next = this.active(member.key, 0);
    if (next) return send(next.ws, roomFrame(Frame.Status, [Health.Healthy]));
    for (const other of this.members) send(other.ws, roomFrame(Frame.EndpointGone, member.key));
  }
}