import { blake3 } from "@noble/hashes/blake3.js";
import { remember } from "./limits";
import { Frame, KEY_BYTES, MAX_PACKET, ROOM_DATA, ROOM_FRAME, ROOM_JOIN } from "./protocol";

const CHALLENGE_CONTEXT = new TextEncoder().encode("iroh-relay handshake v1 challenge signature");
const AUTH_MS = 15_000;

/** A bundle leaves at this size, or this long after the last one left: a lone packet never waits. */
const BUNDLE_BYTES = 32 * 1024;
const BUNDLE_MS = 1;
const BUNDLE_HEAD = 1 + KEY_BYTES;
/** Frame type, the sender's key, congestion bits, datagram size. */
const BATCH_HEAD = 1 + KEY_BYTES + 1 + 2;
const MAX_CONTENTS = MAX_PACKET - BATCH_HEAD;

/** Past this much sent and not yet taken by the device, packets are dropped: QUIC slows down to what its connection carries. */
const BACKLOG_BYTES = 4 * 1024 * 1024;
const MARK_BYTES = 256 * 1024;

const frame = (type: Frame, payload: Uint8Array | number[] = []) => {
  const bytes = new Uint8Array(1 + payload.length);
  bytes[0] = type;
  bytes.set(payload, 1);
  return bytes;
};

const EMPTY = new Uint8Array(0);
const FIRST_BYTES = 4 * 1024;

/** Packets for one device, joined where the protocol lets several datagrams share a frame. */
class Bundle {
  /** Made for each bundle and handed over with it, so a quiet connection holds none. */
  private bytes = EMPTY;
  private length = 0;
  /** The frame still open for more datagrams: where it starts, the size they all have, its congestion bits. */
  private open: { at: number; segment: number; ecn: number } | null = null;

  constructor(private readonly from: Uint8Array) {}

  get size() {
    return this.length;
  }

  isFor(packet: Uint8Array) {
    for (let i = 0; i < KEY_BYTES; i++) if (this.bytes[1 + i] !== packet[1 + i]) return false;
    return true;
  }

  /** Adds one ClientToRelayDatagram or ClientToRelayDatagramBatch frame. */
  add(packet: Uint8Array) {
    this.room(packet.length + BUNDLE_HEAD + 8);
    if (this.length === 0) {
      this.bytes[0] = ROOM_DATA;
      this.bytes.set(packet.subarray(1, 1 + KEY_BYTES), 1);
      this.length = BUNDLE_HEAD;
    }
    const batch = packet[0] === Frame.ClientToRelayDatagramBatch;
    const ecn = packet[1 + KEY_BYTES]!;
    const contents = packet.subarray(1 + KEY_BYTES + (batch ? 3 : 1));
    const segment = batch ? (packet[2 + KEY_BYTES]! << 8) | packet[3 + KEY_BYTES]! : contents.length;
    const open = this.open;
    const joins = open && open.ecn === ecn && (open.segment === segment || (!batch && segment < open.segment)) && this.length - open.at - BATCH_HEAD + contents.length <= MAX_CONTENTS;
    if (!joins) {
      this.close();
      this.open = { at: this.length + 4, segment, ecn };
      this.length += 4 + BATCH_HEAD;
    }
    this.bytes.set(contents, this.length);
    this.length += contents.length;
    // Only a frame's last datagram can be shorter than the rest.
    if (contents.length % this.open!.segment !== 0) this.close();
  }

  private room(more: number) {
    if (this.length + more <= this.bytes.length) return;
    const bytes = new Uint8Array(Math.max(FIRST_BYTES, this.bytes.length * 4, this.length + more));
    bytes.set(this.bytes.subarray(0, this.length));
    this.bytes = bytes;
  }

  private close() {
    if (!this.open) return;
    const { at, segment, ecn } = this.open;
    this.open = null;
    const { bytes } = this;
    const contents = this.length - at - BATCH_HEAD;
    let start = at;
    if (contents <= segment) {
      // A single datagram carries no size: its head is two bytes shorter.
      bytes.copyWithin(at + BATCH_HEAD - 2, at + BATCH_HEAD, this.length);
      this.length -= 2;
      bytes[start++] = Frame.RelayToClientDatagram;
    } else {
      bytes[start++] = Frame.RelayToClientDatagramBatch;
      bytes[at + 2 + KEY_BYTES] = segment >> 8;
      bytes[at + 3 + KEY_BYTES] = segment & 0xff;
    }
    bytes.set(this.from, start);
    bytes[start + KEY_BYTES] = ecn;
    new DataView(bytes.buffer).setUint32(at - 4, this.length - at);
  }

  take(): Uint8Array {
    this.close();
    const taken = this.bytes.subarray(0, this.length);
    this.bytes = EMPTY;
    this.length = 0;
    return taken;
  }
}

/** One device's connection, held at the Cloudflare location nearest to it. */
export class Porter {
  private readonly challenge = crypto.getRandomValues(new Uint8Array(16));
  private readonly room: Promise<WebSocket>;
  private roomSocket: WebSocket | null = null;
  private bundle: Bundle | null = null;
  private flushing: ReturnType<typeof setTimeout> | null = null;
  private flushedAt = 0;
  private sent = 0;
  private taken = 0;
  private marked = 0;
  private closed = false;

  constructor(
    private readonly device: WebSocket,
    room: DurableObjectStub,
    private readonly roomName: string,
  ) {
    device.binaryType = "arraybuffer";
    device.accept();
    device.addEventListener("message", ({ data }) => this.fromDevice(data as string | ArrayBuffer));
    device.addEventListener("close", () => this.close(1000, ""));
    device.addEventListener("error", () => this.close(1011, ""));
    // The room is reached while the device signs, so joining costs one trip instead of two.
    this.room = room.fetch("https://room/", { headers: { upgrade: "websocket" } }).then((reply) => {
      if (reply.status === 507) void remember(this.roomName, true);
      if (!reply.webSocket) throw new Error("the room is full");
      return reply.webSocket;
    });
    this.room.catch(() => this.close(1013, "try again"));
    setTimeout(() => this.roomSocket || this.close(1008, "not authenticated"), AUTH_MS);
    this.toDevice(frame(Frame.ServerChallenge, this.challenge));
  }

  private toDevice(bytes: Uint8Array) {
    try {
      this.device.send(bytes);
    } catch {
      this.close(1011, "");
    }
  }

  private fromDevice(message: string | ArrayBuffer) {
    if (typeof message === "string" || this.closed) return;
    if (message.byteLength === 0 || message.byteLength > MAX_PACKET) return this.close(1009, "bad frame");
    const bytes = new Uint8Array(message);
    const type = bytes[0]!;
    if (!this.bundle) {
      if (type !== Frame.ClientAuth) return this.close(1002, "bad handshake");
      return void this.authenticate(bytes);
    }
    if (type === Frame.ClientToRelayDatagram || type === Frame.ClientToRelayDatagramBatch) {
      if (bytes.length < 1 + KEY_BYTES + (type === Frame.ClientToRelayDatagram ? 2 : 4)) return this.close(1002, "bad frame");
      if (this.bundle.size > 0 && !this.bundle.isFor(bytes)) this.flush();
      this.bundle.add(bytes);
      if (this.bundle.size >= BUNDLE_BYTES || Date.now() - this.flushedAt > BUNDLE_MS) this.flush();
      else this.flushing ??= setTimeout(() => this.flush(), BUNDLE_MS);
    } else if (type === Frame.Ping) {
      bytes[0] = Frame.Pong;
      this.toDevice(bytes);
    } else if (type === Frame.Pong) {
      if (bytes.length === 9) this.taken = Math.max(this.taken, Math.min(this.sent, new DataView(message).getFloat64(1)));
    } else {
      this.close(1002, "bad frame");
    }
  }

  private flush() {
    if (this.flushing !== null) clearTimeout(this.flushing);
    this.flushing = null;
    if (!this.bundle || this.bundle.size === 0) return;
    this.flushedAt = Date.now();
    try {
      this.roomSocket?.send(this.bundle.take());
    } catch {
      this.close(1012, "");
    }
  }

  private fromRoom(message: string | ArrayBuffer) {
    if (typeof message === "string" || this.closed) return;
    const bytes = new Uint8Array(message);
    if (bytes[0] === ROOM_FRAME) return this.toDevice(bytes.subarray(1));
    if (bytes[0] !== ROOM_DATA) return;
    const view = new DataView(message);
    for (let at = BUNDLE_HEAD; at + 4 <= bytes.length; ) {
      const length = view.getUint32(at);
      at += 4;
      if (this.sent - this.taken < BACKLOG_BYTES) {
        this.toDevice(bytes.subarray(at, at + length));
        this.sent += length;
      }
      at += length;
    }
    if (this.sent - this.marked >= MARK_BYTES) {
      // The device answers once it has taken everything before this, with the count it was sent.
      this.marked = this.sent;
      const mark = frame(Frame.Ping, new Uint8Array(8));
      new DataView(mark.buffer).setFloat64(1, this.sent);
      this.toDevice(mark);
    }
  }

  private async authenticate(bytes: Uint8Array) {
    // Frame type, public key, then the signature with its length (64) in front.
    if (bytes.length !== 1 + KEY_BYTES + 1 + 64 || bytes[1 + KEY_BYTES] !== 64) return this.close(1002, "bad handshake");
    const key = bytes.slice(1, 1 + KEY_BYTES);
    const signed = blake3(this.challenge, { context: CHALLENGE_CONTEXT }) as Uint8Array<ArrayBuffer>;
    const proved = await crypto.subtle
      .importKey("raw", key, "Ed25519", false, ["verify"])
      .then((publicKey) => crypto.subtle.verify("Ed25519", publicKey, bytes.slice(2 + KEY_BYTES), signed))
      .catch(() => false);
    if (!proved) {
      const reason = new TextEncoder().encode("signature invalid");
      this.toDevice(frame(Frame.ServerDeniesAuth, [reason.length, ...reason]));
      return this.close(1008, "signature invalid");
    }
    const room = await this.room.catch(() => null);
    if (!room || this.closed) return;
    room.binaryType = "arraybuffer";
    room.accept();
    room.addEventListener("message", ({ data }) => this.fromRoom(data as string | ArrayBuffer));
    room.addEventListener("close", ({ code }) => {
      if (code === 4507) void remember(this.roomName, true);
      this.close(1012, "the room restarted");
    });
    room.addEventListener("error", () => this.close(1012, "the room restarted"));
    this.roomSocket = room;
    this.bundle = new Bundle(key);
    // The room confirms, so the device is told it is in only once packets reach it.
    const join = new Uint8Array(1 + KEY_BYTES);
    join[0] = ROOM_JOIN;
    join.set(key, 1);
    room.send(join);
  }

  private close(code: number, reason: string) {
    if (this.closed) return;
    this.closed = true;
    if (this.flushing !== null) clearTimeout(this.flushing);
    for (const ws of [this.device, this.roomSocket]) {
      try {
        ws?.close(code, reason);
      } catch {}
    }
    if (!this.roomSocket) {
      void this.room.then(
        (ws) => {
          ws.accept();
          ws.close(1000, "");
        },
        () => {},
      );
    }
  }
}