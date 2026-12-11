import net from "node:net";
import path from "node:path";
import { forkDelayed } from "@stella/node-shared/shared/effect-timers.js";

const CALL_TIMEOUT_MS = 2_000;
const RECONNECT_BACKOFF_MS = 30_000;

const MANAGER_PATH = "/org/freedesktop/systemd1";
const MANAGER_INTERFACE = "org.freedesktop.systemd1.Manager";

export type ScopeProperty =
  | { name: string; type: "s"; value: string }
  | { name: string; type: "t"; value: number }
  | { name: string; type: "b"; value: boolean }
  | { name: string; type: "au"; value: readonly number[] };

class Writer {
  private bytes: number[] = [];
  get length() {
    return this.bytes.length;
  }
  align(boundary: number) {
    while (this.bytes.length % boundary !== 0) this.bytes.push(0);
  }
  byte(value: number) {
    this.bytes.push(value & 0xff);
  }
  uint32(value: number) {
    this.align(4);
    this.bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
  }
  uint32At(offset: number, value: number) {
    this.bytes[offset] = value & 0xff;
    this.bytes[offset + 1] = (value >>> 8) & 0xff;
    this.bytes[offset + 2] = (value >>> 16) & 0xff;
    this.bytes[offset + 3] = (value >>> 24) & 0xff;
  }
  uint64(value: number) {
    this.align(8);
    let big = BigInt(Math.max(0, Math.floor(value)));
    for (let i = 0; i < 8; i++) {
      this.bytes.push(Number(big & 0xffn));
      big >>= 8n;
    }
  }
  string(value: string) {
    const encoded = Buffer.from(value, "utf8");
    this.uint32(encoded.length);
    for (const byte of encoded) this.bytes.push(byte);
    this.bytes.push(0);
  }
  signature(value: string) {
    this.bytes.push(value.length);
    for (let i = 0; i < value.length; i++) this.bytes.push(value.charCodeAt(i));
    this.bytes.push(0);
  }
  /** An array: length, padding to the element alignment, then elements. */
  array(elementAlignment: number, writeElements: () => void) {
    this.align(4);
    const lengthAt = this.bytes.length;
    this.uint32(0);
    this.align(elementAlignment);
    const start = this.bytes.length;
    writeElements();
    this.uint32At(lengthAt, this.bytes.length - start);
  }
  toBuffer() {
    return Buffer.from(this.bytes);
  }
}

const writeProperty = (writer: Writer, property: ScopeProperty) => {
  writer.align(8); // struct (sv)
  writer.string(property.name);
  writer.signature(property.type);
  if (property.type === "s") writer.string(property.value);
  else if (property.type === "t") writer.uint64(property.value);
  else if (property.type === "b") writer.uint32(property.value ? 1 : 0);
  else writer.array(4, () => property.value.forEach((pid) => writer.uint32(pid)));
};

type BodyWriter = { signature: string; write: (writer: Writer) => void };

const startTransientUnitBody = (unit: string, properties: readonly ScopeProperty[]): BodyWriter => ({
  signature: "ssa(sv)a(sa(sv))",
  write: (writer) => {
    writer.string(unit);
    writer.string("fail");
    writer.array(8, () => properties.forEach((property) => writeProperty(writer, property)));
    writer.array(8, () => {});
  },
});

const attachProcessesBody = (unit: string, pids: readonly number[]): BodyWriter => ({
  signature: "ssau",
  write: (writer) => {
    writer.string(unit);
    writer.string("");
    writer.array(4, () => pids.forEach((pid) => writer.uint32(pid)));
  },
});

const HEADER_PATH = 1;
const HEADER_INTERFACE = 2;
const HEADER_MEMBER = 3;
const HEADER_ERROR_NAME = 4;
const HEADER_REPLY_SERIAL = 5;
const HEADER_DESTINATION = 6;
const HEADER_SIGNATURE = 8;

const METHOD_RETURN = 2;
const ERROR = 3;
const SIGNAL = 4;

const encodeMethodCall = (serial: number, member: string, body: BodyWriter) => {
  const bodyWriter = new Writer();
  body.write(bodyWriter);
  const bodyBytes = bodyWriter.toBuffer();

  const header = new Writer();
  header.byte(0x6c); // 'l': little endian
  header.byte(1); // METHOD_CALL
  header.byte(0);
  header.byte(1); // protocol version
  header.uint32(bodyBytes.length);
  header.uint32(serial);
  const field = (code: number, type: "o" | "s" | "g", value: string) => {
    header.align(8);
    header.byte(code);
    header.signature(type);
    if (type === "g") header.signature(value);
    else header.string(value);
  };
  header.array(8, () => {
    field(HEADER_PATH, "o", MANAGER_PATH);
    field(HEADER_INTERFACE, "s", MANAGER_INTERFACE);
    field(HEADER_MEMBER, "s", member);
    field(HEADER_DESTINATION, "s", "org.freedesktop.systemd1");
    if (body.signature) field(HEADER_SIGNATURE, "g", body.signature);
  });
  header.align(8);
  return Buffer.concat([header.toBuffer(), bodyBytes]);
};

type Message = {
  type: number;
  replySerial: number | null;
  errorName: string | null;
  member: string | null;
  body: Buffer;
};

const pad = (offset: number, boundary: number) => (offset + boundary - 1) & ~(boundary - 1);

const decodeMessage = (buffer: Buffer): { message: Message; size: number } | null => {
  if (buffer.length < 16) return null;
  if (buffer[0] !== 0x6c) throw new Error("big-endian D-Bus messages are not supported");
  const type = buffer[1]!;
  const bodyLength = buffer.readUInt32LE(4);
  const fieldsLength = buffer.readUInt32LE(12);
  const headerEnd = pad(16 + fieldsLength, 8);
  const size = headerEnd + bodyLength;
  if (buffer.length < size) return null;
  let replySerial: number | null = null;
  let errorName: string | null = null;
  let member: string | null = null;
  let offset = 16;
  const fieldsEnd = 16 + fieldsLength;
  while (offset < fieldsEnd) {
    offset = pad(offset, 8);
    const code = buffer[offset]!;
    const signatureLength = buffer[offset + 1]!;
    const signature = buffer.toString("latin1", offset + 2, offset + 2 + signatureLength);
    offset += 2 + signatureLength + 1;
    if (signature === "s" || signature === "o") {
      offset = pad(offset, 4);
      const length = buffer.readUInt32LE(offset);
      const value = buffer.toString("utf8", offset + 4, offset + 4 + length);
      offset += 4 + length + 1;
      if (code === HEADER_ERROR_NAME) errorName = value;
      if (code === HEADER_MEMBER) member = value;
    } else if (signature === "g") {
      const length = buffer[offset]!;
      offset += 1 + length + 1;
    } else if (signature === "u") {
      offset = pad(offset, 4);
      const value = buffer.readUInt32LE(offset);
      offset += 4;
      if (code === HEADER_REPLY_SERIAL) replySerial = value;
    } else {
      throw new Error(`unexpected D-Bus header field type ${signature}`);
    }
  }
  return {
    message: { type, replySerial, errorName, member, body: buffer.subarray(headerEnd, size) },
    size,
  };
};

/** The body of `JobRemoved(u id, o job, s unit, s result)`. */
const decodeJobRemoved = (body: Buffer): { unit: string; result: string } | null => {
  let offset = 4; // u id
  const string = () => {
    offset = pad(offset, 4);
    const length = body.readUInt32LE(offset);
    const value = body.toString("utf8", offset + 4, offset + 4 + length);
    offset += 4 + length + 1;
    return value;
  };
  try {
    string(); // o job
    const unit = string();
    const result = string();
    return { unit, result };
  } catch {
    return null;
  }
};

type Pending = { resolve: (ok: boolean) => void; cancelTimer: () => void };

class ManagerConnection {
  private socket: net.Socket | null = null;
  private ready: Promise<boolean> | null = null;
  private serial = 0;
  private pending = new Map<number, Pending>();
  private jobWaiters = new Map<string, (result: string | null) => void>();
  private inbound: Buffer = Buffer.alloc(0);
  private failedAt = 0;
  lastError: string | null = null;

  constructor(private readonly socketPath: string) {}

  private fail() {
    const socket = this.socket;
    this.socket = null;
    this.ready = null;
    this.inbound = Buffer.alloc(0);
    for (const pending of this.pending.values()) {
      pending.cancelTimer();
      pending.resolve(false);
    }
    this.pending.clear();
    for (const waiter of this.jobWaiters.values()) waiter(null);
    this.jobWaiters.clear();
    socket?.destroy();
  }

  connect(): Promise<boolean> {
    if (this.ready) return this.ready;
    if (this.failedAt && Date.now() - this.failedAt < RECONNECT_BACKOFF_MS) return Promise.resolve(false);
    const ready = new Promise<boolean>((resolve) => {
      let authenticated = false;
      let authText = "";
      const socket = net.createConnection(this.socketPath);
      this.socket = socket;
      const cancelTimer = forkDelayed(CALL_TIMEOUT_MS, () => finish(false));
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        cancelTimer();
        if (!ok) {
          this.failedAt = Date.now();
          this.fail();
        }
        resolve(ok);
      };
      socket.unref();
      socket.on("error", () => (settled ? this.fail() : finish(false)));
      socket.on("close", () => (settled ? this.fail() : finish(false)));
      socket.on("connect", () => {
        const uid = String(process.getuid?.() ?? "");
        socket.write(Buffer.concat([Buffer.from([0]), Buffer.from(`AUTH EXTERNAL ${Buffer.from(uid).toString("hex")}\r\n`)]));
      });
      socket.on("data", (chunk: Buffer) => {
        if (authenticated) {
          this.receive(chunk);
          return;
        }
        authText += chunk.toString("latin1");
        const lineEnd = authText.indexOf("\r\n");
        if (lineEnd < 0) return;
        if (!authText.startsWith("OK ")) {
          finish(false);
          return;
        }
        authenticated = true;
        socket.write("BEGIN\r\n");
        const rest = Buffer.from(authText.slice(lineEnd + 2), "latin1");
        if (rest.length > 0) this.receive(rest);
        void this.send("Subscribe", { signature: "", write: () => {} }).then(finish);
      });
    });
    this.ready = ready;
    return ready;
  }

  private receive(chunk: Buffer) {
    this.inbound = this.inbound.length ? Buffer.concat([this.inbound, chunk]) : chunk;
    try {
      for (;;) {
        const decoded = decodeMessage(this.inbound);
        if (!decoded) return;
        this.inbound = this.inbound.subarray(decoded.size);
        const { message } = decoded;
        if (message.type === SIGNAL) {
          if (message.member !== "JobRemoved") continue;
          const job = decodeJobRemoved(message.body);
          const waiter = job && this.jobWaiters.get(job.unit);
          if (job && waiter) {
            this.jobWaiters.delete(job.unit);
            waiter(job.result);
          }
          continue;
        }
        if (message.replySerial === null) continue;
        const pending = this.pending.get(message.replySerial);
        if (!pending) continue;
        this.pending.delete(message.replySerial);
        pending.cancelTimer();
        if (message.type === ERROR) this.lastError = message.errorName;
        pending.resolve(message.type === METHOD_RETURN);
      }
    } catch {
      this.fail();
    }
  }

  private send(member: string, body: BodyWriter): Promise<boolean> {
    const socket = this.socket;
    if (!socket) return Promise.resolve(false);
    this.serial = (this.serial % 0x7fffffff) + 1;
    const serial = this.serial;
    return new Promise<boolean>((resolve) => {
      const cancelTimer = forkDelayed(CALL_TIMEOUT_MS, () => {
        this.pending.delete(serial);
        resolve(false);
      });
      this.pending.set(serial, { resolve, cancelTimer });
      socket.write(encodeMethodCall(serial, member, body), (error) => {
        if (!error) return;
        this.pending.delete(serial);
        cancelTimer();
        resolve(false);
      });
    });
  }

  async call(member: string, body: BodyWriter): Promise<boolean> {
    if (!(await this.connect())) return false;
    return this.send(member, body);
  }

  async startUnit(unit: string, body: BodyWriter): Promise<string | null> {
    if (!(await this.connect())) return null;
    return new Promise<string | null>((resolve) => {
      let settled = false;
      const settle = (result: string | null) => {
        if (settled) return;
        settled = true;
        cancelTimer();
        if (this.jobWaiters.get(unit) === settle) this.jobWaiters.delete(unit);
        resolve(result);
      };
      const cancelTimer = forkDelayed(CALL_TIMEOUT_MS, () => settle(null));
      // Registered before the call goes out: the signal can arrive in the
      // same read as the reply.
      this.jobWaiters.set(unit, settle);
      void this.send("StartTransientUnit", body).then((ok) => {
        if (!ok) settle(null);
      });
    });
  }
}

let connection: ManagerConnection | null = null;

const managerConnection = (runtimeDir: string) => {
  const socketPath = path.join(runtimeDir, "systemd", "private");
  if (!connection) connection = new ManagerConnection(socketPath);
  return connection;
};

export const warmUpScopeConnection = (runtimeDir: string): void => {
  void managerConnection(runtimeDir).connect();
};

export const startTransientScope = async (
  runtimeDir: string,
  unit: string,
  properties: readonly ScopeProperty[],
): Promise<boolean> =>
  (await managerConnection(runtimeDir).startUnit(unit, startTransientUnitBody(unit, properties))) === "done";

export const stopScope = (runtimeDir: string, unit: string): Promise<boolean> =>
  managerConnection(runtimeDir).call("StopUnit", {
    signature: "ss",
    write: (writer) => {
      writer.string(unit);
      writer.string("replace");
    },
  });

export const attachProcessesToScope = (runtimeDir: string, unit: string, pids: readonly number[]): Promise<boolean> =>
  pids.length === 0
    ? Promise.resolve(true)
    : managerConnection(runtimeDir).call("AttachProcessesToUnit", attachProcessesBody(unit, pids));

