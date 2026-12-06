import { randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import path from "node:path";
import { z } from "zod";
import { engineNative } from "@stella/node-shared/shared/engine-native";
import {
  releaseOwnerLock,
  tryAcquireOwnerLock,
} from "@stella/node-shared/shared/owner-lock";

import {
  getStellaInAppBrowserInitEndpoint,
  getStellaInAppBrowserInitTokenPath,
  type StellaInAppBrowserInitEndpoint,
} from "@stella/node-shared/tools/stella-browser-bridge-config";

const MAX_REQUEST_BYTES = 16 * 1024;
const DISCOVERY_LOCK_TIMEOUT_MS = 5_000;
const DISCOVERY_LOCK_RETRY_MS = 10;
const ENDPOINT_PROBE_TIMEOUT_MS = 250;

type FileIdentity = Readonly<{ device: number; inode: number }>;

const delay = (durationMs: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, durationMs));

const acquireDiscoveryLock = async (lockPath: string): Promise<() => void> => {
  const deadline = performance.now() + DISCOVERY_LOCK_TIMEOUT_MS;
  for (;;) {
    const lock = tryAcquireOwnerLock(lockPath);
    if (lock.acquired) return () => releaseOwnerLock(lockPath, lock.owner);
    if (performance.now() >= deadline) {
      throw new Error(
        `Timed out acquiring browser bootstrap discovery lock: ${lockPath}`,
      );
    }
    await delay(DISCOVERY_LOCK_RETRY_MS);
  }
};

const readFileIdentity = (filePath: string): FileIdentity | null => {
  try {
    const stat = lstatSync(filePath);
    return { device: stat.dev, inode: stat.ino };
  } catch {
    return null;
  }
};

const sameFileIdentity = (
  left: FileIdentity | null,
  right: FileIdentity | null,
): boolean =>
  left !== null &&
  right !== null &&
  left.device === right.device &&
  left.inode === right.inode;

const endpointIsLive = (socketPath: string): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let settled = false;
    const finish = (live: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(live);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(ENDPOINT_PROBE_TIMEOUT_MS, () => {
      finish(true);
    });
  });

export type InAppBrowserBootstrapServerOptions = {
  token: string;
  ensureReady: (
    capability: InAppBrowserBootstrapCapability,
  ) => Promise<InAppBrowserBootstrapResult>;
  getExtensionStatus?: () => Promise<boolean | null>;
  endpoint?: StellaInAppBrowserInitEndpoint;
  tokenPath?: string;
  log?: (event: string, fields: Record<string, string | number>) => void;
};

export type InAppBrowserBootstrapCapability = Readonly<{
  sessionId: string;
  turnId: string;
  ownerLeaseId: string;
  ownerLeaseIssuedAt: number;
  recover?: boolean;
}>;

export type InAppBrowserBootstrapResult = Readonly<{
  bridgeSessionId: string;
  capabilityExpiresAt: number;
}>;

let cachedBootstrapSchemas: {
  ensureRequest: z.ZodType<{
    action: "ensure";
    token: unknown;
    sessionId: string;
    turnId: string;
    ownerLeaseId: string;
    ownerLeaseIssuedAt: number;
    recover?: boolean | undefined;
  }>;
  extensionStatusRequest: z.ZodType<{
    action: "extension_status";
    token: unknown;
  }>;
} | null = null;

const getBootstrapSchemas = () => {
  if (cachedBootstrapSchemas) return cachedBootstrapSchemas;
  const capabilityString = z.string().trim().min(1).max(512);
  cachedBootstrapSchemas = {
    ensureRequest: z.strictObject({
      action: z.literal("ensure"),
      token: z.unknown(),
      sessionId: capabilityString,
      turnId: capabilityString,
      ownerLeaseId: capabilityString,
      ownerLeaseIssuedAt: z.number().int().positive(),
      recover: z.boolean().optional(),
    }),
    extensionStatusRequest: z.strictObject({
      action: z.literal("extension_status"),
      token: z.unknown(),
    }),
  };
  return cachedBootstrapSchemas;
};

const sameToken = (received: unknown, expected: string) => {
  if (typeof received !== "string") return false;
  const receivedBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  return (
    receivedBytes.length === expectedBytes.length &&
    timingSafeEqual(receivedBytes, expectedBytes)
  );
};

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export class InAppBrowserBootstrapServer {
  private readonly options: InAppBrowserBootstrapServerOptions;
  private readonly endpoint: StellaInAppBrowserInitEndpoint;
  private readonly tokenPath: string;
  private readonly sockets = new Set<Socket>();
  private readonly ownerId = randomUUID();
  private readonly discoveryLockPath: string;
  private endpointIdentity: FileIdentity | null = null;
  private server: Server | null = null;
  private startPromise: Promise<void> | null = null;

  constructor(options: InAppBrowserBootstrapServerOptions) {
    this.options = options;
    this.endpoint = options.endpoint ?? getStellaInAppBrowserInitEndpoint();
    this.tokenPath = options.tokenPath ?? getStellaInAppBrowserInitTokenPath();
    this.discoveryLockPath = `${this.tokenPath}.lock`;
  }

  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.server?.listening) return Promise.resolve();
    const promise = this.startInternal().finally(() => {
      if (this.startPromise === promise) this.startPromise = null;
    });
    this.startPromise = promise;
    return promise;
  }

  async stop(): Promise<void> {
    await this.startPromise?.catch(() => {});
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    const releaseDiscoveryLock = await acquireDiscoveryLock(this.discoveryLockPath);
    try {
      if (server?.listening) {
        await this.closeServerPreservingForeignEndpoint(server);
      }
      this.removeOwnedDiscoveryFilesLocked();
    } finally {
      releaseDiscoveryLock();
    }
  }

  private async startInternal(): Promise<void> {
    mkdirSync(path.dirname(this.tokenPath), { recursive: true, mode: 0o700 });
    const releaseDiscoveryLock = await acquireDiscoveryLock(this.discoveryLockPath);
    try {
      const filesystemEndpointPath = this.filesystemEndpointPath();
      if (
        filesystemEndpointPath &&
        engineNative()?.net.carries?.(filesystemEndpointPath) !== true
      ) {
        mkdirSync(path.dirname(filesystemEndpointPath), { recursive: true, mode: 0o700 });
        const existingIdentity = readFileIdentity(filesystemEndpointPath);
        if (existingIdentity) {
          if (await endpointIsLive(filesystemEndpointPath)) {
            const error = new Error(
              `Browser bootstrap endpoint is already in use: ${filesystemEndpointPath}`,
            ) as NodeJS.ErrnoException;
            error.code = "EADDRINUSE";
            throw error;
          }
          if (
            !sameFileIdentity(
              readFileIdentity(filesystemEndpointPath),
              existingIdentity,
            )
          ) {
            const error = new Error(
              `Browser bootstrap endpoint changed during stale probe: ${filesystemEndpointPath}`,
            ) as NodeJS.ErrnoException;
            error.code = "EADDRINUSE";
            throw error;
          }
        }
        rmSync(filesystemEndpointPath, { force: true });
      }
      const server = createServer((socket) => this.handleSocket(socket));
      this.server = server;
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(this.endpoint);
      });
      // A listening server still reports failed accepts (EMFILE and the
      // like) as "error"; without a listener that is an uncaught exception
      // in Electron's main process. The server keeps listening.
      server.on("error", (error: NodeJS.ErrnoException) => {
        this.options.log?.("browser-bootstrap.server-error", {
          errorMessage: error.message,
          ...(error.code ? { errorCode: error.code } : {}),
        });
      });
      this.endpointIdentity = filesystemEndpointPath
        ? readFileIdentity(filesystemEndpointPath)
        : null;
      this.publishToken();
    } catch (error) {
      const server = this.server;
      this.server = null;
      if (server) {
        if (server.listening) {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        } else {
          try {
            server.close();
          } catch {}
        }
      }
      this.removeOwnedEndpoint();
      throw error;
    } finally {
      releaseDiscoveryLock();
    }
  }

  private filesystemEndpointPath(): string | null {
    return "path" in this.endpoint && process.platform !== "win32"
      ? this.endpoint.path
      : null;
  }

  private publishToken() {
    const temporaryPath = `${this.tokenPath}.${this.ownerId}.tmp`;
    try {
      writeFileSync(temporaryPath, this.options.token, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      if (process.platform !== "win32") chmodSync(temporaryPath, 0o600);
      renameSync(temporaryPath, this.tokenPath);
    } finally {
      rmSync(temporaryPath, { force: true });
    }
  }

  private handleSocket(socket: Socket) {
    this.sockets.add(socket);
    // Callers give up on their own deadline or when their call is cancelled
    // and close the connection, sometimes while this side is still working on
    // the answer. Writing that answer then fails (EPIPE, ECONNRESET), and an
    // "error" with no listener is an uncaught exception in Electron's main
    // process, which shows the user an error dialog. A caller that left is
    // normal: drop the connection.
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.setTimeout(5 * 60_000, () => socket.destroy());
    socket.once("close", () => this.sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) {
        socket.removeAllListeners("data");
        this.reply(
          socket,
          false,
          "Browser initialization request is too large.",
        );
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline).trim();
      socket.removeAllListeners("data");
      void this.handleRequest(socket, line);
    });
  }

  private async handleRequest(socket: Socket, line: string) {
    const request = { action: "unknown", receivedAt: Date.now() };
    try {
      const parsed: unknown = JSON.parse(line);
      const action =
        typeof parsed === "object" && parsed !== null
          ? (parsed as { action?: unknown }).action
          : undefined;
      if (action === "ensure" || action === "extension_status") {
        request.action = action;
      }
      const schemas = getBootstrapSchemas();
      const statusRequest = schemas.extensionStatusRequest.safeParse(parsed);
      if (
        statusRequest.success &&
        this.options.getExtensionStatus &&
        sameToken(statusRequest.data.token, this.options.token)
      ) {
        const connected = await this.options.getExtensionStatus();
        this.reply(socket, true, undefined, { connected }, request);
        return;
      }
      const payload = schemas.ensureRequest.safeParse(parsed);
      if (
        !payload.success ||
        !sameToken(payload.data.token, this.options.token)
      ) {
        this.reply(
          socket,
          false,
          "Unauthorized browser initialization request.",
        );
        return;
      }
      const result = await this.options.ensureReady({
        sessionId: payload.data.sessionId,
        turnId: payload.data.turnId,
        ownerLeaseId: payload.data.ownerLeaseId,
        ownerLeaseIssuedAt: payload.data.ownerLeaseIssuedAt,
        ...(payload.data.recover ? { recover: true } : {}),
      });
      this.reply(socket, true, undefined, result, request);
    } catch (error) {
      this.reply(socket, false, errorMessage(error), undefined, request);
    }
  }

  private reply(
    socket: Socket,
    success: boolean,
    error?: string,
    data?: InAppBrowserBootstrapResult | { connected: boolean | null },
    request?: Readonly<{ action: string; receivedAt: number }>,
  ) {
    const answerMs = request ? Date.now() - request.receivedAt : 0;
    const callerLeft = () => {
      if (!request) return;
      this.options.log?.("browser-bootstrap.caller-left", {
        action: request.action,
        answerMs,
      });
    };
    if (socket.destroyed || !socket.writable) {
      callerLeft();
      return;
    }
    socket.once("error", callerLeft);
    socket.end(
      `${JSON.stringify({
        success,
        ...(error ? { error } : {}),
        ...(data ? { data } : {}),
      })}\n`,
    );
  }

  private ownsPublishedToken(): boolean {
    try {
      return sameToken(
        readFileSync(this.tokenPath, "utf8"),
        this.options.token,
      );
    } catch {
      return false;
    }
  }

  private removeOwnedEndpoint() {
    const filesystemEndpointPath = this.filesystemEndpointPath();
    if (
      filesystemEndpointPath &&
      sameFileIdentity(
        readFileIdentity(filesystemEndpointPath),
        this.endpointIdentity,
      )
    ) {
      rmSync(filesystemEndpointPath, { force: true });
    }
    this.endpointIdentity = null;
  }

  private async closeServerPreservingForeignEndpoint(server: Server) {
    let preservedPath: string | null = null;
    const filesystemEndpointPath = this.filesystemEndpointPath();
    if (
      filesystemEndpointPath &&
      this.endpointIdentity &&
      !sameFileIdentity(
        readFileIdentity(filesystemEndpointPath),
        this.endpointIdentity,
      )
    ) {
      preservedPath = `${filesystemEndpointPath}.${this.ownerId}.preserved`;
      rmSync(preservedPath, { force: true });
      linkSync(filesystemEndpointPath, preservedPath);
    }
    try {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      if (preservedPath) {
        try {
          linkSync(preservedPath, filesystemEndpointPath!);
          rmSync(preservedPath, { force: true });
        } catch {}
      }
    }
  }

  private removeOwnedDiscoveryFilesLocked() {
    if (!this.ownsPublishedToken()) {
      this.endpointIdentity = null;
      return;
    }
    this.removeOwnedEndpoint();
    rmSync(this.tokenPath, { force: true });
  }
}
