import { readFileSync } from "node:fs";
import net from "node:net";
import { parseLentAiEndpoint } from "@stella/contracts/lent-ai";
import { writeLentAiEndpoint, type LentAiRegistration } from "../kernel/shared/lent-ai-endpoint.js";
import { forkDelayed, type HostTimerHandle } from "./effect-runtime.js";

const TARGET_WAIT_MS = 30_000;
const MAX_HELD_BYTES = 8 * 1024 * 1024;

type Phase = "awake" | "pending" | "asleep";

type Link = {
  client: net.Socket;
  upstream: net.Socket | null;
  connected: boolean;
  held: Buffer[];
  heldBytes: number;
  outstanding: boolean;
  upgraded: boolean;
};

const isRegistration = (value: unknown): value is LentAiRegistration => {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.port === "number" &&
    Number.isInteger(record.port) &&
    record.port > 0 &&
    typeof record.token === "string" &&
    record.token.length >= 32 &&
    typeof record.file === "string" &&
    record.file.length > 0
  );
};

export class LentAiFront {
  private server: net.Server | null = null;
  private listening: Promise<number> | null = null;
  private target: LentAiRegistration | null = null;
  private published: LentAiRegistration | null = null;
  private phase: Phase = "awake";
  private readonly links = new Set<Link>();
  private waker: ((reason: string) => void) | null = null;
  private targetWait: HostTimerHandle | null = null;
  private preferredPort = 0;

  /** What a hibernating host hands to its next generation: the port borrowers know and the registration they read. */
  hibernateState(): { port: number; published: LentAiRegistration } | null {
    const address = this.server?.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return port && this.published ? { port, published: this.published } : null;
  }

  /** The next generation takes the front back on the same port (the engine carried its listener) before any borrower calls. */
  restoreFromHibernate(state: { port: number; published: LentAiRegistration }): void {
    this.preferredPort = state.port;
    this.published = state.published;
    void this.listen().catch(() => {});
  }

  async register(value: unknown): Promise<{ url: string }> {
    if (!isRegistration(value)) throw new Error("A lent AI registration needs a port, a token and a file.");
    const port = await this.listen();
    const url = `http://127.0.0.1:${port}`;
    this.target = value;
    this.published = value;
    writeLentAiEndpoint(value.file, JSON.stringify({ url, token: value.token, pid: process.pid }));
    this.targetWait?.cancel();
    this.targetWait = null;
    for (const link of this.links) if (link.held.length > 0 && !link.upstream) this.dial(link);
    return { url };
  }

  setWaker(waker: ((reason: string) => void) | null): void {
    this.waker = waker;
  }

  busy(): boolean {
    for (const link of this.links) {
      if (link.outstanding || link.held.length > 0 || (link.upstream && !link.connected)) return true;
    }
    return false;
  }

  setPhase(phase: Phase): void {
    const previous = this.phase;
    this.phase = phase;
    if (phase === "asleep") this.target = null;
    if (phase === "awake" && previous === "pending") {
      for (const link of this.links) this.flush(link);
    }
    if (phase === "asleep") {
      for (const link of this.links) if (link.held.length > 0) this.flush(link);
    }
  }

  workerGone(): void {
    this.target = null;
  }

  close(): void {
    this.targetWait?.cancel();
    this.targetWait = null;
    for (const link of [...this.links]) this.drop(link);
    this.server?.close();
    this.server = null;
    this.listening = null;
    this.target = null;
    const published = this.published;
    this.published = null;
    if (!published) return;
    try {
      if (parseLentAiEndpoint(readFileSync(published.file, "utf8"))?.token === published.token) {
        writeLentAiEndpoint(published.file, "");
      }
    } catch {}
  }

  private listen(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      const server = net.createServer((client) => this.accept(client));
      server.once("error", (error) => {
        this.listening = null;
        reject(error);
      });
      server.listen(this.preferredPort, "127.0.0.1", () => {
        const address = server.address();
        this.server = server;
        resolve(typeof address === "object" && address ? address.port : 0);
      });
    });
    return this.listening;
  }

  private accept(client: net.Socket): void {
    const link: Link = { client, upstream: null, connected: false, held: [], heldBytes: 0, outstanding: false, upgraded: false };
    this.links.add(link);
    client.on("data", (chunk: Buffer) => this.fromClient(link, chunk));
    client.on("close", () => this.drop(link));
    client.on("error", () => this.drop(link));
  }

  private fromClient(link: Link, chunk: Buffer): void {
    if (this.phase !== "pending" && link.upstream && link.connected && link.held.length === 0) {
      link.outstanding = true;
      link.upstream.write(chunk);
      return;
    }
    link.held.push(chunk);
    link.heldBytes += chunk.length;
    if (link.heldBytes > MAX_HELD_BYTES) link.client.pause();
    if (this.phase !== "pending") this.flush(link);
  }

  private flush(link: Link): void {
    if (link.held.length === 0) return;
    if (link.upstream) {
      if (!link.connected) return;
      link.outstanding = true;
      for (const chunk of link.held.splice(0)) link.upstream.write(chunk);
      link.heldBytes = 0;
      link.client.resume();
      return;
    }
    this.dial(link);
  }

  private dial(link: Link): void {
    const target = this.target;
    if (!target) {
      this.awaitTarget();
      return;
    }
    const upstream = net.connect(target.port, "127.0.0.1");
    link.upstream = upstream;
    link.connected = false;
    upstream.on("connect", () => {
      if (link.upstream !== upstream) return;
      link.connected = true;
      if (this.phase !== "pending") this.flush(link);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (link.upstream !== upstream) return;
      if (link.outstanding && chunk.subarray(0, 12).toString("latin1") === "HTTP/1.1 101") link.upgraded = true;
      link.outstanding = false;
      link.client.write(chunk);
    });
    const ended = () => this.upstreamEnded(link, upstream);
    upstream.on("close", ended);
    upstream.on("error", ended);
  }

  private upstreamEnded(link: Link, upstream: net.Socket): void {
    if (link.upstream !== upstream) return;
    const refused = !link.connected;
    link.upstream = null;
    link.connected = false;
    if (refused && link.held.length > 0) {
      this.target = null;
      this.awaitTarget();
      return;
    }
    const sleeping = this.phase !== "awake" || this.target === null;
    if (sleeping && !link.upgraded && !link.outstanding) return;
    this.drop(link);
  }

  private awaitTarget(): void {
    if (this.waker) this.waker("lent-ai");
    if (this.targetWait) return;
    this.targetWait = forkDelayed(TARGET_WAIT_MS, () => {
      this.targetWait = null;
      if (this.target) return;
      for (const link of [...this.links]) if (link.held.length > 0) this.drop(link);
    });
  }

  private drop(link: Link): void {
    if (!this.links.delete(link)) return;
    link.upstream?.destroy();
    link.upstream = null;
    link.client.destroy();
  }
}

const FRONTS = Symbol.for("stella.runtime.lent-ai-fronts");

export const lentAiFrontFor = (stellaAppDir: string): LentAiFront => {
  const registry = ((globalThis as Record<symbol, unknown>)[FRONTS] ??= new Map<string, LentAiFront>()) as Map<string, LentAiFront>;
  let front = registry.get(stellaAppDir);
  if (!front) {
    front = new LentAiFront();
    registry.set(stellaAppDir, front);
  }
  return front;
};

export const dropLentAiFront = (stellaAppDir: string): void => {
  const registry = (globalThis as Record<symbol, unknown>)[FRONTS] as Map<string, LentAiFront> | undefined;
  registry?.get(stellaAppDir)?.close();
  registry?.delete(stellaAppDir);
};