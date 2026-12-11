import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type UploadJob =
  | { kind: "upload"; id: number; path: string; url: string; headers: Record<string, string>; bytes: number }
  | { kind: "spool"; id: number; dataUrl: string; path: string }
  | { kind: "cancel"; id: number };

export type UploadFailure = "canceled" | "changed" | "unreadable" | "network" | "rejected";

export type UploadReply =
  | { id: number; kind: "progress"; sent: number }
  | { id: number; kind: "done"; bytes: number }
  | { id: number; kind: "failed"; failure: UploadFailure; status?: number; message: string };

const CHUNK_BYTES = 256 * 1024;
const PROGRESS_EVERY_MS = 120;

declare const self: { onmessage: ((event: MessageEvent<UploadJob>) => void) | null; postMessage(message: UploadReply): void };

const running = new Map<number, AbortController>();
const reply = (message: UploadReply) => self.postMessage(message);

class Failed extends Error {
  constructor(readonly failure: UploadFailure, message: string, readonly status?: number) {
    super(message);
  }
}

type Sink = { sent(bytes: number): void; signal: AbortSignal };

const proxyFor = (host: string): URL | null => {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy || "";
  if (!raw) return null;
  const skip = (process.env.NO_PROXY || process.env.no_proxy || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const h = host.toLowerCase();
  if (skip.some((s) => s === "*" || h === s.replace(/^\./u, "") || h.endsWith(s.startsWith(".") ? s : "." + s))) return null;
  try {
    return new URL(raw.includes("://") ? raw : "http://" + raw);
  } catch {
    return null;
  }
};

const readHead = (socket: import("node:net").Socket): Promise<{ head: string; rest: Buffer }> =>
  new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const at = buffered.indexOf("\r\n\r\n");
      if (at < 0) return;
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      resolve({ head: buffered.subarray(0, at).toString("latin1"), rest: buffered.subarray(at + 4) });
    };
    const onError = (error: Error) => reject(new Failed("network", error.message));
    const onClose = () => reject(new Failed("network", "The connection closed before an answer."));
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });

/** One PUT over a TLS socket, writing the file as the socket drains, so "sent" follows what the network took. */
async function putOverSocket(url: URL, headers: Record<string, string>, handle: import("node:fs/promises").FileHandle, size: number, sink: Sink): Promise<void> {
  const net = await import("node:net");
  const tls = await import("node:tls");
  const port = Number(url.port || 443);
  const proxy = proxyFor(url.hostname);
  let raw: import("node:net").Socket | undefined;
  if (proxy) {
    raw = net.connect(Number(proxy.port || 80), proxy.hostname);
    const auth = proxy.username ? "Proxy-Authorization: Basic " + Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64") + "\r\n" : "";
    raw.write("CONNECT " + url.hostname + ":" + port + " HTTP/1.1\r\nHost: " + url.hostname + ":" + port + "\r\n" + auth + "\r\n");
    const { head } = await readHead(raw);
    if (!/^HTTP\/1\.[01] 200/u.test(head)) throw new Failed("network", "The proxy refused the connection (" + head.split("\r\n")[0] + ").");
  }
  const socket = tls.connect({ ...(raw ? { socket: raw } : { host: url.hostname, port }), servername: url.hostname });
  const stop = () => socket.destroy(new Error("Canceled."));
  sink.signal.addEventListener("abort", stop, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", () => resolve());
      socket.once("error", (error) => reject(new Failed(sink.signal.aborted ? "canceled" : "network", error.message)));
    });
    const answer = readHead(socket);
    let answered = false;
    answer.then(() => (answered = true), () => undefined);
    const lines = ["PUT " + url.pathname + url.search + " HTTP/1.1", "Host: " + url.host, "Content-Length: " + size, "Connection: close"];
    for (const [key, value] of Object.entries(headers)) if (!/^(host|content-length|connection)$/iu.test(key)) lines.push(key + ": " + value);
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    let offset = 0;
    while (offset < size && !answered) {
      if (sink.signal.aborted) throw new Failed("canceled", "Canceled.");
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, offset);
      if (bytesRead === 0) throw new Failed("changed", "The file got shorter while it was sending.");
      offset += bytesRead;
      if (!socket.write(bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead))) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            socket.off("close", onClose);
            resolve();
          };
          const onClose = () => {
            socket.off("drain", onDrain);
            if (answered) resolve();
            else reject(new Failed(sink.signal.aborted ? "canceled" : "network", "The connection closed while sending."));
          };
          socket.once("drain", onDrain);
          socket.once("close", onClose);
        });
      }
      sink.sent(Math.max(0, offset - socket.writableLength));
    }
    const { head, rest } = await answer.catch((error: unknown) => {
      throw sink.signal.aborted ? new Failed("canceled", "Canceled.") : error;
    });
    const status = Number(/^HTTP\/1\.[01] (\d{3})/u.exec(head)?.[1] ?? 0);
    if (status < 200 || status >= 300) throw new Failed("rejected", ("The upload was refused (" + status + "). " + rest.toString("utf8").slice(0, 200)).trim(), status);
  } finally {
    sink.signal.removeEventListener("abort", stop);
    socket.destroy();
  }
}

async function upload(job: Extract<UploadJob, { kind: "upload" }>, abort: AbortController): Promise<number> {
  const handle = await open(job.path, "r").catch((error: Error) => {
    throw new Failed("unreadable", error.message);
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    void handle.close().catch(() => undefined);
  };
  try {
    const size = (await handle.stat()).size;
    if (size !== job.bytes) throw new Failed("changed", `The file is ${size} bytes now, not ${job.bytes}.`);
    let told = 0;
    const sent = (bytes: number) => {
      const now = performance.now();
      if (now - told < PROGRESS_EVERY_MS && bytes < size) return;
      told = now;
      reply({ id: job.id, kind: "progress", sent: bytes });
    };
    const url = new URL(job.url);
    if (url.protocol === "https:" && (await import("node:tls").then(() => true, () => false))) {
      await putOverSocket(url, job.headers, handle, size, { sent, signal: abort.signal });
      return size;
    }
    const response = await fetch(job.url, {
      method: "PUT",
      headers: { ...job.headers, "content-length": String(size) },
      body: Bun.file(job.path),
      signal: abort.signal,
    }).catch((error: Error) => {
      if (abort.signal.aborted) throw new Failed("canceled", "Canceled.");
      throw new Failed("network", error.message);
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Failed("rejected", ("The upload was refused (" + response.status + "). " + text.slice(0, 200)).trim(), response.status);
    }
    await response.body?.cancel().catch(() => undefined);
    sent(size);
    return size;
  } finally {
    close();
  }
}

async function spool(job: Extract<UploadJob, { kind: "spool" }>): Promise<number> {
  const comma = job.dataUrl.indexOf(",");
  if (!job.dataUrl.startsWith("data:") || comma < 0) throw new Failed("unreadable", "Not a data URL.");
  const head = job.dataUrl.slice(5, comma);
  const body = job.dataUrl.slice(comma + 1);
  const bytes = head.endsWith(";base64") ? Buffer.from(body, "base64") : Buffer.from(decodeURIComponent(body), "utf8");
  await mkdir(dirname(job.path), { recursive: true, mode: 0o700 });
  const partial = `${job.path}.part`;
  try {
    await writeFile(partial, bytes, { mode: 0o600 });
    await rename(partial, job.path);
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw new Failed("unreadable", (error as Error).message);
  }
  return bytes.byteLength;
}

self.onmessage = (event) => {
  const job = event.data;
  if (job.kind === "cancel") {
    running.get(job.id)?.abort();
    return;
  }
  const abort = new AbortController();
  running.set(job.id, abort);
  const work = job.kind === "upload" ? upload(job, abort) : spool(job);
  void work.then(
    (bytes) => reply({ id: job.id, kind: "done", bytes }),
    (error: unknown) => {
      const failed = error instanceof Failed ? error : new Failed(abort.signal.aborted ? "canceled" : "network", (error as Error)?.message ?? String(error));
      reply({ id: job.id, kind: "failed", failure: abort.signal.aborted ? "canceled" : failed.failure, message: failed.message, ...(failed.status ? { status: failed.status } : {}) });
    },
  ).finally(() => running.delete(job.id));
};