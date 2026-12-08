/**
 * The native ABI the Hermes host's JS shims call: one Node-API module per namespace, installed by the
 * engine on `globalThis.__stellaNative` before any JS runs (T2d implements it in Rust on T2a's
 * registration API). Published as "T2b capability table" in INTERFACES.md.
 *
 * Conventions every function follows:
 * - `Bytes` arguments are borrowed for the duration of a synchronous call; an async call copies them
 *   before it returns, so the caller may reuse its buffer at once.
 * - Returned `ArrayBuffer`s are external buffers over native memory, owned by JS from then on.
 * - Failures throw (sync) or reject (async) an Error carrying Node's fields: `code` ("ENOENT"),
 *   `errno` (negative), `syscall`, `path`, `dest`, with Node's message format
 *   ("ENOENT: no such file or directory, open '/x'").
 * - `...Async` functions return a Promise settled on the JS thread; their work runs off it.
 * - `Handle`s are positive integers; events for them reach the module's sink, called on the JS thread.
 */

export type Bytes = Uint8Array | ArrayBuffer;
export type Handle = number;
export type EventSink = (handle: Handle, kind: string, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => void;

export interface ProcessInfo {
  pid: number;
  ppid: number;
  platform: "linux" | "darwin" | "win32";
  arch: "x64" | "arm64";
  execPath: string;
  argv: string[];
  execArgv: string[];
  uid: number;
  gid: number;
  hostname: string;
  homedir: string;
  tmpdir: string;
  username: string;
  shell: string | null;
  osRelease: string;
  osType: string;
  osVersion: string;
  totalmem: number;
  cpuCount: number;
  cpuModel: string;
  versions: Record<string, string>;
  timeZone: string;
  locale: string;
}

export interface CoreNative {
  /**
   * Optional VM async-context slot (T2g): a value the VM saves when a promise reaction or `await` continuation is created
   * and restores when it runs. When present, AsyncLocalStorage sits on it and async code can stay native; when absent,
   * the Host graph is lowered to generators driven by `__stellaAsync`, which carries the same slot in JS.
   */
  asyncContext?: { get(): unknown; set(value: unknown): void };
  /** Monotonic milliseconds since the process started (performance.now). */
  now(): number;
  /** Wall-clock epoch milliseconds when the process started (performance.timeOrigin). */
  readonly timeOrigin: number;
  readonly info: ProcessInfo;
  /** The environment at start, as `KEY=VALUE` strings. */
  env(): string[];
  /** Sets (value) or removes (null) a variable in the native environment, which children inherit. */
  setEnv(key: string, value: string | null): void;
  cwd(): string;
  chdir(dir: string): void;
  /** Arms the one JS timer: `onTimer` fires once after `ms`. A new call replaces the pending one; -1 disarms. */
  setTimer(ms: number): void;
  /** Runs `onTick` once at the next loop turn, after pending I/O events (setImmediate). */
  requestTick(): void;
  /** The loop's callback: kind 1 = the armed deadline passed, 2 = a requested tick, 3 = the drain `requestDrain` asked for. */
  setLoopSink(sink: (kind: 1 | 2 | 3) => void): void;
  /** Once the VM's current microtask checkpoint has drained, calls the loop sink with kind 3 and drains microtasks again (Node's nextTick queue runs there). */
  requestDrain?(): void;
  /** Evaluates a script or module factory through the engine's bytecode cache (key = content hash, null = uncached); returns its completion value. */
  loadUnit?(key: string | null, url: string, code: string | Uint8Array): unknown;
  /** A line or chunk to the process's stdout (1) or stderr (2). */
  writeStd(fd: 1 | 2, data: Bytes | string): void;
  rss(): number;
  memoryUsage(): { rss: number; heapTotal: number; heapUsed: number; external: number; arrayBuffers: number };
  /** Microseconds of CPU time: [user, system]. */
  cpuUsage(): [number, number];
  resourceUsage(): Record<string, number>;
  /** Nanoseconds from a monotonic clock as [seconds, nanoseconds]. */
  hrtime(): [number, number];
  kill(pid: number, signal: string | number): void;
  exit(code: number): never;
  /** Delivers the named signals (SIGINT, SIGTERM, SIGHUP, SIGUSR1, SIGUSR2, SIGBREAK) to `sink`. */
  watchSignals(names: string[], sink: (name: string) => void): void;
  setPriority(pid: number, priority: number): void;
  getPriority(pid: number): number;
  /** A full collection of the JS heap followed by a native heap trim (Bun.gc(true) / Bun.shrink()). */
  gc(): void;
  /** UTF-8 bytes of a string (TextEncoder; this Hermes build has none). */
  utf8Encode(text: string): ArrayBuffer;
  /** A string from UTF-8 bytes, U+FFFD for invalid sequences unless `fatal` (TextDecoder). */
  utf8Decode(bytes: Bytes, fatal?: boolean): string;
  /** Blocks the JS thread for `ms` (Atomics.wait / Bun.sleepSync). */
  sleepSync(ms: number): void;
  /** This VM's generation: 1 on first boot, +1 for each fresh VM the engine started after a reload, OOM or fatal. */
  generation?(): number;
  /** Replaces this VM with a fresh generation; with a reason, as a fatal VM death (Event::Dead, counted toward giving up). */
  reloadVm?(reason?: string): boolean;
}

/** Stat as 14 numbers: dev, ino, mode, nlink, uid, gid, rdev, size, blksize, blocks, atimeMs, mtimeMs, ctimeMs, birthtimeMs. */
export type StatArray = Float64Array;

export interface FsNative {
  /** `undefined` when the path is missing and `throwIfMissing` is false. */
  stat(path: string, followLinks: boolean, throwIfMissing: boolean): StatArray | undefined;
  statAsync(path: string, followLinks: boolean): Promise<StatArray>;
  fstat(fd: number): StatArray;
  access(path: string, mode: number): boolean;
  /** Throws Node's ENOENT / EACCES (EPERM on Windows) when `path` lacks `mode`. */
  accessCheck(path: string, mode: number): void;
  accessAsync(path: string, mode: number): Promise<void>;
  readFile(path: string): ArrayBuffer;
  readFileUtf8(path: string): string;
  readFileAsync(path: string, utf8: boolean): Promise<ArrayBuffer | string>;
  /** `flags` are O_* bits (append, exclusive); `mode` applies to a new file. */
  writeFile(path: string, data: Bytes | string, flags: number, mode: number): void;
  writeFileAsync(path: string, data: Bytes | string, flags: number, mode: number): Promise<void>;
  /** A descriptor the VM owns until it is closed or the VM generation ends; operations pin the file when they are called. */
  open(path: string, flags: number, mode: number): number;
  openAsync(path: string, flags: number, mode: number): Promise<number>;
  close(fd: number): void;
  closeAsync(fd: number): Promise<void>;
  /** Reads into `target[offset..offset+length]` in place; `position` -1 reads at the file's cursor. */
  read(fd: number, target: Uint8Array, offset: number, length: number, position: number): number;
  /** Up to `length` bytes at `position` (-1: the cursor); the bytes come back instead of filling a caller's buffer, which can't be held across threads. */
  readAsync(fd: number, length: number, position: number): Promise<ArrayBuffer>;
  /** One write, which may be partial: the byte count written. */
  write(fd: number, data: Bytes | string, offset: number, length: number, position: number): number;
  writeAsync(fd: number, data: Bytes | string, offset: number, length: number, position: number): Promise<number>;
  /** Every byte of the range, retrying partial writes; throws on the first error or a write that makes no progress. */
  writeAll(fd: number, data: Bytes | string, offset: number, length: number, position: number): void;
  writeAllAsync(fd: number, data: Bytes | string, offset: number, length: number, position: number): Promise<void>;
  fsync(fd: number): void;
  /** Absent on engines built before it; `fsync` then. */
  fsyncAsync?(fd: number): Promise<void>;
  ftruncate(fd: number, length: number): void;
  fchmod(fd: number, mode: number): void;
  /** The first directory made, as Node returns for `recursive`. */
  mkdir(path: string, recursive: boolean, mode: number): string | undefined;
  mkdirAsync(path: string, recursive: boolean, mode: number): Promise<string | undefined>;
  mkdtemp(prefix: string): string;
  mkdtempAsync(prefix: string): Promise<string>;
  /** Names, and with `withTypes` a parallel Uint8Array of kinds: 1 file, 2 dir, 3 symlink, 4 other. */
  readdir(path: string, withTypes: boolean): [string[], Uint8Array | null];
  readdirAsync(path: string, withTypes: boolean): Promise<[string[], Uint8Array | null]>;
  rm(path: string, recursive: boolean, force: boolean): void;
  rmAsync(path: string, recursive: boolean, force: boolean): Promise<void>;
  rmdir(path: string): void;
  rmdirAsync(path: string): Promise<void>;
  unlink(path: string): void;
  unlinkAsync(path: string): Promise<void>;
  rename(from: string, to: string): void;
  renameAsync(from: string, to: string): Promise<void>;
  copyFile(from: string, to: string, flags: number): void;
  copyFileAsync(from: string, to: string, flags: number): Promise<void>;
  cpAsync(from: string, to: string, recursive: boolean, force: boolean): Promise<void>;
  link(target: string, path: string): void;
  linkAsync(target: string, path: string): Promise<void>;
  symlink(target: string, path: string, type: string | null): void;
  symlinkAsync(target: string, path: string, type: string | null): Promise<void>;
  readlink(path: string): string;
  readlinkAsync(path: string): Promise<string>;
  realpath(path: string): string;
  realpathAsync(path: string): Promise<string>;
  chmod(path: string, mode: number): void;
  chmodAsync(path: string, mode: number): Promise<void>;
  utimes(path: string, atimeMs: number, mtimeMs: number): void;
  utimesAsync(path: string, atimeMs: number, mtimeMs: number): Promise<void>;
  /** Watches a file or folder; events (handle, "rename" | "change", filename | null), (handle, "error", code). */
  watch(path: string, recursive: boolean): Handle;
  unwatch(handle: Handle): void;
  /** Keeps the watch past this VM's reset: a change under it wakes a hibernated host. */
  wakeOnChange?(handle: Handle, names?: string, suffixes?: string, skipSuffixes?: string, skipDirs?: string): void;
  setSink(sink: EventSink): void;
}

export interface SpawnOptions {
  file: string;
  args: string[];
  cwd?: string;
  /** `KEY=VALUE` strings; absent inherits the native environment. */
  env?: string[];
  /** Per descriptor: "pipe", "ignore", "inherit", or a file descriptor to hand the child; from descriptor 3 on, a pipe is a
   * duplex socket, "inherit" is "ignore", and "ipc" opens Node's JSON-lines IPC channel there (NODE_CHANNEL_FD). */
  stdio: [StdioSpec, StdioSpec, StdioSpec, ...Array<StdioSpec | "ipc">];
  detached?: boolean;
  windowsHide?: boolean;
  windowsVerbatimArguments?: boolean;
  argv0?: string;
}
export type StdioSpec = "pipe" | "ignore" | "inherit" | number;

export interface SpawnSyncResult {
  pid: number;
  status: number | null;
  signal: string | null;
  stdout: ArrayBuffer | null;
  stderr: ArrayBuffer | null;
  /** Set when the process could not start or the timeout/maxBuffer stopped it. */
  error?: { code: string; errno: number; syscall: string; message: string };
}

export interface ProcNative {
  /** Children not yet reaped. */
  live?(): number;
  /**
   * Starts a child; events (h, "stdout" | "stderr", ArrayBuffer), (h, "end", "stdout" | "stderr"), (h, "message", json), (h, "disconnect"),
   * (h, "exit", code | null, signal | null) as soon as the child dies, then (h, "close") once its stdio and IPC have ended too.
   */
  /** `extra`: a net socket handle per extra pipe (descriptor 3 on), null for the other extra descriptors. */
  spawn(options: SpawnOptions): { handle: Handle; pid: number; extra: Array<Handle | null> };
  spawnSync(options: SpawnOptions & { input?: Bytes | string; timeoutMs?: number; maxBuffer?: number; killSignal?: string }): SpawnSyncResult;
  /** Resolves once the bytes reached the child's stdin pipe. */
  writeStdin(handle: Handle, data: Bytes | string): Promise<void>;
  closeStdin(handle: Handle): void;
  sendIpc(handle: Handle, json: string): void;
  /** Signals the child through its owner: never once it is reaped. False when it is gone. */
  kill(handle: Handle, signal: string | number): boolean;
  /** Stops reading stdout (1) or stderr (2) until resume: the child blocks on a full pipe. */
  pause(handle: Handle, fd: 1 | 2): void;
  resume(handle: Handle, fd: 1 | 2): void;
  /** Closes the IPC channel; idempotent. */
  disconnect(handle: Handle): void;
  setSink(sink: EventSink): void;
}

export interface NetNative {
  /**
   * Blocks the JS thread: connects to a unix socket / Windows named pipe, writes `message` (half-closing on unix) and reads until EOF or
   * `until` appears, within `timeoutMs`. For startup handshakes (single-instance lock) that must finish before the host goes on.
   */
  requestSync(target: string, message: Bytes | string, timeoutMs: number, until?: Bytes | string | null): { connected: boolean; reply: ArrayBuffer; closed: boolean; timedOut: boolean };
  /**
   * Unix socket / Windows named pipe (`path`) or TCP: a socket handle at once, dialing in the background; then (h, "connect", remoteAddress?, remotePort?)
   * or (h, "error", code, message, errno) and (h, "close", true). Writes and end() before the connection wait for it; destroy() cancels the dial.
   */
  connect(target: { path?: string; host?: string; port?: number }): Handle;
  /** Events (server, "connection", socketHandle, remoteAddress, remotePort), (server, "error", code). */
  listen(target: { path?: string; host?: string; port?: number; backlog?: number; exclusive?: boolean }): { handle: Handle; port: number; address: string };
  /** Adopts an inherited descriptor (pipe or socket) as a socket handle. */
  adopt(fd: number): Handle;
  /** Resolves when the bytes are handed to the OS (backpressure for large writes). */
  write(handle: Handle, data: Bytes | string): Promise<void>;
  end(handle: Handle): void;
  destroy(handle: Handle): void;
  pause(handle: Handle): void;
  resume(handle: Handle): void;
  setNoDelay(handle: Handle, on: boolean): void;
  closeServer(handle: Handle): void;
  /** Connected or dialing sockets. */
  live?(): number;
  /** Keeps every listening server through a hibernation, holding its events (and those of connections it accepts) from now on; `listen` on the same path, or host and nonzero port, adopts it and gets them. */
  carryAll?(): number;
  /** Whether this process carries a listener on `path` no generation adopted yet (`listen` on it takes it back). */
  carries?(path: string): boolean;
  /**
   * Keeps connection `handle` open across VM generations under `name`: not counted by `live`, left open by a reset, its events held
   * meanwhile (one arriving while the host hibernates wakes it). False when it is gone.
   */
  keep?(handle: Handle, name: string): boolean;
  /** The connection kept under `name`, taken back by this generation with the events held for it; 0 when there is none. */
  kept?(name: string): Handle;
  /** Closes carried servers no generation adopted, with the connections they accepted meanwhile. */
  closeCarried?(): void;
  /** Socket events: (h, "data", ArrayBuffer), (h, "end"), (h, "close", hadError), (h, "error", code, message). */
  setSink(sink: EventSink): void;
  lookup(host: string, family: 0 | 4 | 6): Promise<Array<{ address: string; family: 4 | 6 }>>;
}

export interface HttpRequestEvent {
  id: number;
  method: string;
  url: string;
  /** Flat [name, value, name, value, ...], names lower-cased. */
  headers: string[];
  body: ArrayBuffer | null;
  remoteAddress: string;
  upgrade: boolean;
}

export interface HttpNative {
  /** An HTTP/1.1 server; events (server, "request", HttpRequestEvent), (server, "error", code), (server, "closed") once a closed server's last connection ended. */
  serve(options: { host: string; port: number; path?: string; maxBodyBytes?: number; idleTimeoutS?: number }): { handle: Handle; port: number };
  /** Requests not answered yet. */
  live?(): number;
  /** Keeps every server and its unanswered requests through a hibernation; `serve` on the same path, or host and nonzero port, adopts it. */
  carryAll?(): number;
  closeCarried?(): void;
  respond(requestId: number, status: number, headers: string[], body: Bytes | string | null): void;
  /** Streaming response: head now, then chunks, then end. */
  respondHead(requestId: number, status: number, headers: string[]): void;
  respondChunk(requestId: number, data: Bytes | string): Promise<void>;
  respondEnd(requestId: number): void;
  /**
   * Completes a WebSocket upgrade on a request whose `upgrade` was set; the socket's events go to the ws sink (no "open" event: it is open on return;
   * a handoff that fails closes it with 1006). `maxPayloadBytes` caps one message.
   */
  upgrade(requestId: number, protocol: string | null, maxPayloadBytes?: number): Handle;
  /** Stops accepting; graceful still answers in-flight requests, `force` drops every connection now (a later forced call upgrades a graceful one). */
  close(server: Handle, force?: boolean): void;
  /** Drops a pending request's connection unanswered (a refused upgrade). */
  destroy(requestId: number): void;
  setSink(sink: EventSink): void;
}

export interface FetchStart {
  url: string;
  method: string;
  headers: string[];
  body?: Bytes | string | null;
  /** The request body streams from this file. */
  bodyFile?: string;
  /** The body comes later through sendBody/endBody. */
  streamingBody?: boolean;
  redirect: "follow" | "manual" | "error";
  timeoutMs?: number;
  /** "env": HTTPS_PROXY/HTTP_PROXY/NO_PROXY as undici's EnvHttpProxyAgent reads them. */
  proxy?: "env" | "none" | string;
  decompress: boolean;
  /** "public": resolve, then refuse private, loopback and link-local addresses, and connect to the vetted address. */
  reach?: "any" | "public";
  /** Connect only to these addresses (the caller already resolved and vetted the URL's host); no proxy, no pooled connection. */
  pin?: string[];
}

export interface FetchNative {
  /** Requests in flight. */
  live?(): number;
  /**
   * Events (h, "head", status, statusText, headers[], finalUrl), (h, "body", ArrayBuffer) (a decoded piece of at most 64 KiB; reading continues
   * after the JS sink ran it, and stops while `pause`d), (h, "whole", ArrayBuffer, gap), (h, "end"), (h, "error", code, message).
   * After `collect`, the rest of the body arrives as one "whole" buffer; its first `gap` bytes are zeros standing for the "body" bytes already sent (gap is 0 when the length isn't known in advance, and the earlier chunks come first).
   */
  start(request: FetchStart): Handle;
  /** The caller will read the whole body (Response.arrayBuffer/bytes/text): read it into one buffer instead of chunk events. */
  collect(handle: Handle): void;
  sendBody(handle: Handle, data: Bytes | string): Promise<void>;
  endBody(handle: Handle): void;
  /** Flow control for a body read through a ReadableStream: no "body" events while paused. */
  pause(handle: Handle): void;
  resume(handle: Handle): void;
  abort(handle: Handle): void;
  setSink(sink: EventSink): void;
}

export interface WsNative {
  /** Events (h, "open", protocol, extensions), (h, "message", string | ArrayBuffer), (h, "close", code, reason, wasClean), (h, "error", message), (h, "silent"). */
  open(url: string, protocols: string[], headers: string[]): Handle;
  send(handle: Handle, data: Bytes | string): void;
  /** Graceful close; the peer gets 30 s to answer. While connecting it cancels the attempt (then "error" and "close" 1006). Handshakes time out after 30 s. */
  close(handle: Handle, code: number, reason: string): void;
  /** Drops the connection at once; one "close" (1006) follows. */
  terminate(handle: Handle): void;
  bufferedAmount(handle: Handle): number;
  /**
   * Sends `text` every `intervalMs` from the native side; 0 stops. Text frames equal to `pong` are consumed there, except the first one after JS itself sent `text` or after "silent" (a JS probe sees its answer). With `silenceMs` > 0,
   * one "silent" event follows `silenceMs` without any frame (re-armed by the next frame). A healthy quiet socket never wakes JS.
   */
  keepalive(handle: Handle, intervalMs: number, text: string, pong?: string | null, silenceMs?: number): void;
  /** Answers text frames equal to `request` with `response` natively, without delivering them; null stops. */
  autoReply(handle: Handle, request: string, response: string | null): void;
  /** Open connections not carried. */
  live?(): number;
  /** Keeps an open connection (and its keepalive) through a hibernation. */
  carry?(handle: Handle): boolean;
  /** Marks a connection a hibernation may close: it no longer counts in `live`. */
  droppable?(handle: Handle): void;
  /** Takes a carried connection back in a later generation, with the messages and close held for it (delivered in order to the sink set now). */
  adopt?(handle: Handle): boolean;
  closeCarried?(): void;
  setSink(sink: EventSink): void;
}

export type HashAlgorithm = "md5" | "sha1" | "sha256" | "sha384" | "sha512" | "blake3";
export type P256SignatureFormat = "compact" | "der" | "recovered";
export type KeyHandle = number;

export interface CryptoNative {
  /** Bun.hash (Zig's Wyhash) of the bytes (a string as UTF-8), as a signed 64-bit BigInt: take BigInt.asUintN(64, …). */
  wyhash(data: Bytes | string, seed?: number | bigint): bigint;
  fillRandom(target: Uint8Array): void;
  hash(algorithm: HashAlgorithm, data: Bytes | string): ArrayBuffer;
  hashCreate(algorithm: HashAlgorithm): Handle;
  hmacCreate(algorithm: HashAlgorithm, key: Bytes | string): Handle;
  hashUpdate(handle: Handle, data: Bytes | string): void;
  /** Ends and frees the context. */
  hashDigest(handle: Handle): ArrayBuffer;
  hashCopy(handle: Handle): Handle;
  pbkdf2(password: Bytes | string, salt: Bytes | string, iterations: number, length: number, digest: HashAlgorithm): ArrayBuffer;
  pbkdf2Async(password: Bytes | string, salt: Bytes | string, iterations: number, length: number, digest: HashAlgorithm): Promise<ArrayBuffer>;
  /** One-shot symmetric cipher: aes-128-cbc, aes-256-cbc, aes-128-gcm, aes-256-gcm, chacha20-poly1305. */
  cipher(algorithm: string, encrypt: boolean, key: Bytes, iv: Bytes, data: Bytes, aad: Bytes | null, tag: Bytes | null, padding: boolean): { data: ArrayBuffer; tag: ArrayBuffer | null };
  /** `raw` + `private` takes the 32-byte private scalar or seed for algorithm "ED25519", "X25519" or "P-256". */
  keyImport(format: "pem" | "der" | "jwk" | "raw" | "spki" | "pkcs8", kind: "public" | "private" | "secret", data: Bytes | string, algorithm: string | null): KeyHandle;
  keyExport(key: KeyHandle, format: "pem" | "der" | "jwk" | "raw" | "spki" | "pkcs8"): ArrayBuffer | string;
  keyInfo(key: KeyHandle): { type: "public" | "private" | "secret"; asymmetricKeyType: string | null; namedCurve: string | null; modulusLength: number | null; size: number };
  keyPublic(key: KeyHandle): KeyHandle;
  /** ed25519, x25519, ec-p256, ec-p384, rsa (modulusLength, publicExponent). */
  keyGenerate(type: string, options: { modulusLength?: number; publicExponent?: number }): [KeyHandle, KeyHandle];
  keyFree(key: KeyHandle): void;
  /** `digest` null for Ed25519; ECDSA signatures in "der" or "ieee-p1363" (WebCrypto). */
  sign(digest: HashAlgorithm | null, key: KeyHandle, data: Bytes, dsaEncoding: "der" | "ieee-p1363"): ArrayBuffer;
  verify(digest: HashAlgorithm | null, key: KeyHandle, data: Bytes, signature: Bytes, dsaEncoding: "der" | "ieee-p1363"): boolean;
  ecdh(privateKey: KeyHandle, publicKey: KeyHandle): ArrayBuffer;
  hkdf(digest: HashAlgorithm, ikm: Bytes, salt: Bytes, info: Bytes, length: number): ArrayBuffer;
  /** @noble/curves semantics: a 32-byte Ed25519 seed's public key, and its RFC 8032 signature. */
  ed25519Public(seed: Bytes): ArrayBuffer;
  ed25519Sign(seed: Bytes, message: Bytes): ArrayBuffer;
  /** Cofactored equation over the exact bytes; `zip215` accepts unreduced encodings, otherwise encodings must be canonical and a small-order key is refused. */
  ed25519Verify(signature: Bytes, message: Bytes, publicKey: Bytes, zip215: boolean): boolean;
  /** The public key of `secret`, or with `publicKey` the shared secret; throws on an all-zero result. */
  x25519(secret: Bytes, publicKey: Bytes | null): ArrayBuffer;
  p256Public(secret: Bytes, compressed: boolean): ArrayBuffer;
  /** RFC 6979 ECDSA, low-S, 64-byte r || s; `prehash` hashes `message` with SHA-256, otherwise it is the digest. */
  p256Sign(secret: Bytes, message: Bytes, prehash: boolean, lowS: boolean, extraEntropy: Bytes | null, format: P256SignatureFormat): ArrayBuffer;
  p256Verify(signature: Bytes, message: Bytes, publicKey: Bytes, prehash: boolean, lowS: boolean, format: P256SignatureFormat): boolean;
  /** Post-quantum (FIPS 204 / 203), the hybrid pieces in packages/contracts/pq-hybrid.ts. */
  mldsaKeygen(level: 44 | 65, seed: Bytes | null): { publicKey: ArrayBuffer; secretKey: ArrayBuffer };
  /** `rnd`: the 32 signing-randomness bytes (FIPS 204 hedged signing draws them when null). */
  mldsaSign(level: 44 | 65, secretKey: Bytes, message: Bytes, context: Bytes | null, rnd?: Bytes | null): ArrayBuffer;
  mldsaVerify(level: 44 | 65, publicKey: Bytes, message: Bytes, signature: Bytes, context: Bytes | null): boolean;
  mlkemKeygen(seed: Bytes | null): { publicKey: ArrayBuffer; secretKey: ArrayBuffer };
  mlkemEncapsulate(publicKey: Bytes): { cipherText: ArrayBuffer; sharedSecret: ArrayBuffer };
  mlkemDecapsulate(secretKey: Bytes, cipherText: Bytes): ArrayBuffer;
  /** X-Wing as @noble/post-quantum `ml_kem768_x25519`: 32-byte secret key (seed), 1216-byte public key, 1120-byte cipher text. */
  xwingKeygen(seed: Bytes | null): { publicKey: ArrayBuffer; secretKey: ArrayBuffer };
  xwingEncapsulate(publicKey: Bytes, randomness: Bytes | null): { cipherText: ArrayBuffer; sharedSecret: ArrayBuffer };
  xwingDecapsulate(secretKey: Bytes, cipherText: Bytes): ArrayBuffer;
}

export type ZlibKind = "deflate" | "deflateRaw" | "gzip" | "inflate" | "inflateRaw" | "gunzip" | "brotliCompress" | "brotliDecompress";

export interface ZlibNative {
  /** Decompressed output past `maxOutputLength` (default buffer.kMaxLength) throws RangeError ERR_BUFFER_TOO_LARGE. */
  process(kind: ZlibKind, data: Bytes, level: number, maxOutputLength?: number): ArrayBuffer;
  processAsync(kind: ZlibKind, data: Bytes, level: number, maxOutputLength?: number): Promise<ArrayBuffer>;
  create(kind: ZlibKind, level: number): Handle;
  /** Feeds a chunk (`final`: the input ends here) and returns at most `maxChunk` bytes (default 64 KiB) of output; `pull` returns the rest. The stream is freed when it fails, or once `final` was pushed and its output drained. */
  push(handle: Handle, data: Bytes, final: boolean, maxChunk?: number): ArrayBuffer;
  /** The next `maxChunk` bytes of output; empty when the stream needs input or is drained. */
  pull(handle: Handle, maxChunk?: number): ArrayBuffer;
  free(handle: Handle): void;
  crc32(data: Bytes | string, initial: number): number;
}

export type SqlValue = null | number | bigint | string | Uint8Array;

export type TransformOps = { resize?: { width: number; height: number; fit: "fill" | "contain" | "cover" | "inside" }; rotate?: number; flipX?: boolean; flipY?: boolean; crop?: { x: number; y: number; width: number; height: number } };
export type TransformOutput = { format: "png" | "jpeg" | "webp"; quality?: number };

export interface SqliteNative {
  open(path: string, readonly: boolean, create: boolean): Handle;
  close(db: Handle): void;
  exec(db: Handle, sql: string): void;
  prepare(db: Handle, sql: string): Handle;
  finalize(statement: Handle): void;
  columns(statement: Handle): string[];
  /** Params: positional array or named record (keys with or without $ : @). */
  run(statement: Handle, params: SqlValue[] | Record<string, SqlValue> | null): { changes: number; lastInsertRowid: number | bigint };
  /** Rows as objects (`asArrays` false) or arrays; `safeIntegers` returns INTEGER as bigint. */
  all(statement: Handle, params: SqlValue[] | Record<string, SqlValue> | null, asArrays: boolean, safeIntegers: boolean): unknown[];
  get(statement: Handle, params: SqlValue[] | Record<string, SqlValue> | null, asArrays: boolean, safeIntegers: boolean): unknown;
  inTransaction(db: Handle): boolean;
  /** A SQLite thread answering `packages/agent/src/storage/bun-sqlite.ts`'s database-worker requests in order, off the JS thread. */
  laneOpen(config: { busyTimeoutMs: number; autoCheckpointPages: number; journalSizeLimitBytes: number; pageCacheKiB: number; cacheSize: number }): Handle;
  /** `text` is the path for "open" and the SQL otherwise; a single object in `params` binds by name. "get" resolves a row object or undefined, "all" row objects, "runCounted" the change count. */
  laneRequest(lane: Handle, dbId: number, op: "open" | "close" | "exec" | "run" | "runCounted" | "get" | "all", text: string | null, params: SqlValue[] | null, autoCheckpointPages: number | null): Promise<unknown>;
  /** Ends the thread; connections close without a checkpoint and queued requests reject. */
  laneClose(lane: Handle): void;
  /** Moves an open connection's WAL checkpoints off the JS thread: SQLite's in-COMMIT autocheckpoint is replaced by PASSIVE checkpoints on a native thread with its own connection (at 1,000 frames, or after 10 s without commits); nothing runs while the WAL is clean. */
  checkpointOffThread(db: Handle): Handle;
  /** Hands the connection's checkpoints back to SQLite (wal_autocheckpoint 1000). */
  checkpointRelease(handle: Handle): void;
}

export interface ImageNative {
  /** Header-only probe: no pixel decode. */
  probe(source: Bytes | string): { width: number; height: number; format: string; orientation: number } | null;
  /** Decode (EXIF-oriented), resize, encode, off the JS thread. Source is bytes or a file path. `quality` 1–100 (default 80) for jpeg and webp; webp at 100 is lossless.
   * `trimBottom` runs first: the rows below the last one that differs from pixel (0,0) by more than `tolerance` (sum of |dR|+|dG|+|dB|, default 18) are cut, keeping max(minHeight, drawn + pad); the result is then `{ data, drawn }`. */
  transformAsync(source: Bytes | string, ops: TransformOps & { trimBottom: { pad?: number; minHeight?: number; tolerance?: number } }, output: TransformOutput): Promise<{ data: ArrayBuffer; drawn: number }>;
  transformAsync(source: Bytes | string, ops: TransformOps, output: TransformOutput): Promise<ArrayBuffer>;
  /** transformAsync on the JS thread, for callers with a synchronous contract (Electron's nativeImage). */
  transform(source: Bytes | string, ops: TransformOps, output: TransformOutput): ArrayBuffer;
  decodeRgba(source: Bytes | string): { width: number; height: number; data: ArrayBuffer };
  encodeRgba(rgba: Bytes, width: number, height: number, format: "png" | "jpeg" | "webp", quality: number): ArrayBuffer;
  /**
   * Port of @stella/theme `renderGradientPixels` (same blob falloff and overlay), written as a PNG (fast filter, deflate
   * level 1) to `dir/fileName` by exclusive create, mode 0600, then rename; on the blocking pool. Replaces gradient-worker.ts.
   */
  renderGradientAsync(plan: { bg: GradientRgb; blobs: Array<{ x: number; y: number; radius: number; alpha: number; color: GradientRgb }>; overlayAlpha: number }, width: number, height: number, out: { dir: string; fileName: string }): Promise<{ path: string; width: number; height: number }>;
}

export type GradientRgb = { r: number; g: number; b: number };

/**
 * On the engine's existing pulldown-cmark parser (rune_kit::Markdown). Whole-document calls only: a JS callback per node
 * would cross the VM boundary thousands of times per reply.
 */
export interface MarkdownNative {
  /** Replaces `Bun.markdown.render(asInline(raw), INLINE_CALLBACKS, { strikethrough: true })`; applies `asInline` itself (idempotent, so raw or escaped source both work): emphasis/strong/code/link markers stripped, images dropped, inline html kept as text, soft and hard breaks → "\n". */
  inlineText(source: string, options?: { strikethrough?: boolean }): string;
  /** Replaces `markdownPlainText`: paragraphs joined by a blank line, other blocks by "\n", table rows by "\n" with tab-separated cells, images and html dropped. */
  plainText(source: string, options?: { tables?: boolean; strikethrough?: boolean; tasklists?: boolean }): string;
}

export type IntlKind = "DateTimeFormat" | "NumberFormat" | "RelativeTimeFormat" | "PluralRules" | "Collator" | "ListFormat" | "Segmenter" | "DisplayNames";

export interface IntlNative {
  /** A formatter for (kind, canonical locale list, options); the JS side caches it by its key. */
  create(kind: IntlKind, locales: string[], options: string): Handle;
  /** resolvedOptions() as JSON. */
  resolved(formatter: Handle): string;
  format(formatter: Handle, value: number | string | string[], unit: string | null): string;
  /** formatToParts as a flat [type, value, type, value, ...]. */
  formatToParts(formatter: Handle, value: number | string | string[], unit: string | null): string[];
  formatRange(formatter: Handle, start: number, end: number): string;
  select(formatter: Handle, n: number): string;
  compare(formatter: Handle, a: string, b: string): number;
  /** Segment boundaries of `text` as UTF-16 offsets, plus word-likeness for word granularity. */
  segment(formatter: Handle, text: string): Int32Array;
  canonicalize(locales: string[]): string[];
  supported(kind: IntlKind, locales: string[]): string[];
  /** Offset from UTC in minutes for an IANA zone at an instant. */
  zoneOffset(zone: string, epochMs: number): number;
  free(formatter: Handle): void;
}

export interface WorkerNative {
  /**
   * A second JS runtime on its own thread: evaluates the `setBoot` script, then `entry` (a file, or CommonJS source over the shims' builtins when
   * `isSource`). `env` (KEY=VALUE lines) becomes the worker's own `process.env`, apart from the process's env table. `maxHeapMb` caps the worker's
   * heap (default: the main VM's cap); a worker over its cap ends with an "error" and exit code 1, the main VM is untouched.
   * Events (h, "message", json, ArrayBuffer[]), (h, "error", message), (h, "exit", code).
   */
  spawn(entry: string, workerData: string, env: string[] | null, isSource?: boolean, maxHeapMb?: number): Handle;
  /** `json` is the shim's structured-clone tree; `buffers` are its binary parts in order, delivered as the "message" event's second argument. */
  post(handle: Handle, json: string, buffers: ArrayBuffer[]): void;
  terminate(handle: Handle): void;
  setSink(sink: EventSink): void;
  /** The script every worker runs before its entry (the shims and module linker the main host booted with); null clears it. */
  setBoot(source: string | null): void;
  /** Inside a worker: true, with the parent's `workerData` JSON and the `env` lines it was given. */
  isWorker?: boolean;
  workerData?: string | null;
  env?: string[];
  /** Inside a worker: a message to the parent, and the parent's messages (JSON text). */
  parentPost?(json: string, buffers: ArrayBuffer[]): void;
  setParentSink?(fn: (json: string, buffers: ArrayBuffer[]) => void): void;
}

/** OS services the host reached through bun:ffi; each is one native function instead of a dlopen. */
export interface PlatformNative {
  /** First installed family among `candidates` (fontconfig, DirectWrite, CoreText); replaces `fc-match` spawns in ui/theme/system-font.ts. */
  systemFontFamily(candidates: string[]): string | null;
  /** Seconds since the last user input on this seat (XScreenSaver / ext-idle-notify, CGEventSource, GetLastInputInfo). */
  systemIdleSeconds(): number;
  /** macOS TCC state for camera, microphone, screen, accessibility. */
  mediaAccess(kind: "camera" | "microphone" | "screen" | "accessibility"): "granted" | "denied" | "not-determined" | "restricted" | "unknown";
  requestMediaAccess(kind: "camera" | "microphone" | "screen" | "accessibility"): Promise<boolean>;
  /** The default audio output device (macOS CoreAudio). */
  defaultAudioOutput(): { name: string; uid: string } | null;
  /** Windows: DPAPI CryptProtectData / CryptUnprotectData for the current user. */
  protectData(data: Bytes, entropy: Bytes | null): ArrayBuffer;
  unprotectData(data: Bytes, entropy: Bytes | null): ArrayBuffer;
  /** Windows registry string (REG_SZ / REG_EXPAND_SZ) or null. */
  registryString(hive: "HKCU" | "HKLM", key: string, value: string): string | null;
  /** Windows: primary monitor work area and screen size in physical pixels (per-monitor-v2 aware) and the system DPI. */
  workArea(): { x: number; y: number; width: number; height: number; dpi: number; screenWidth: number; screenHeight: number };
  /** Windows: whether this process could create the first instance of the named pipe (no other process owns it); the probe pipe is closed again. */
  firstPipeInstance(name: string): boolean;
  isProcessorFeaturePresent(feature: number): boolean;
  /** Full image path of a process, or null. */
  processImagePath(pid: number): string | null;
}

export interface StellaNative {
  core: CoreNative;
  fs: FsNative;
  proc: ProcNative;
  net: NetNative;
  http: HttpNative;
  fetch: FetchNative;
  ws: WsNative;
  /** What carried handles hold through a hibernation. */
  custody?: {
    /** The hibernation did not happen: every carried handle goes back to this generation with its held events, in order. */
    abort(): void;
    /** Events held for carried handles no generation adopted yet. */
    held(): number;
    /** Held now and the most held since the last call (events, and bytes of the custody budget taken). */
    stats(): { events: number; bytes: number; mostEvents: number; mostBytes: number };
  };
  crypto: CryptoNative;
  zlib: ZlibNative;
  sqlite: SqliteNative;
  image: ImageNative;
  intl: IntlNative;
  markdown: MarkdownNative;
  worker: WorkerNative;
  platform: PlatformNative;
  rune?: RuneNative;
  transpile?: TranspileNative;
}

/** The engine's in-process bridge (INTERFACES.md "T2a hermes-core"); absent when the host is its own process. */
export interface RuneNative {
  /** One bridge frame, 4-byte little-endian length prefix included. */
  send(frame: Bytes): void;
  /** Engine → host NDJSON batches; chunks held before the first listener are delivered to it. */
  listen(fn: (chunk: Uint8Array | ArrayBuffer) => void): void;
  /** First node, text, blob and request id for this VM generation's host: above everything a dead generation sent. */
  idBase?(): number;
  /**
   * Hibernates the host: the VM is disposed after this task, natives' carried handles stay open and their events wait, and the
   * next generation boots in place on a carried event, an engine event for the host (input, focus, pointer entering a window,
   * tray, deep link), or at `wakeAtMs` (epoch ms). `carry` (JSON text) comes back from `carried()` in that generation.
   */
  hibernate?(wakeAtMs: number | null, carry: string | null, quietMs?: number): boolean;
  /** The carry of the hibernation this generation woke from, once; null otherwise. */
  carried?(): string | null;
  /** True in a generation that woke from a hibernation. */
  woke?(): boolean;
  /** Milliseconds since the engine last sent the host anything (input, window and system events). */
  quietMs?(): number;
  /** No window has keyboard focus or the pointer over it. */
  unattended?(): boolean;
  engineHolds?(): string | null;
  /** Events still held for carried handles this generation has not adopted (each adoption delivers its own, in order). */
  releaseCustody?(): number;
  /** The woken UI drew what it restores: input held while dormant is replayed now. */
  restored?(): void;
  /** JSON text `{ appearance, quiet }`: the appearance seeded from the last run (null while unknown) and a quiet relaunch's state, for the launch frame without waiting on the engine loop. */
  launch?(): string;
}

/** The engine's oxc module pipeline (engine/transpile), the same call as the `stella-transpile` JSON-lines server. */
export interface TranspileNative {
  /** Bun.resolveSync: `spec` from the directory `from` (or a file's directory), with Bun's import conditions; throws MODULE_NOT_FOUND. */
  resolve?(spec: string, from: string): string;
  /** `config` and `request` as JSON text (INTERFACES.md "T2c module format"); resolves with the ModulesBuild JSON text or rejects with the build error. */
  buildAsync(pipeline: string, config: string, request: string): Promise<string>;
  /** `buildAsync` on the calling thread, for a synchronous `require` of a TypeScript file. */
  build(pipeline: string, config: string, request: string): string;
  /** Drops a pipeline's state (its incremental hashes). */
  dispose(pipeline: string): void;
  /** The host kernel's build (`host/hermes-main.ts`), as ModulesBuild JSON text; the engine calls it to boot. */
  kernel(): string;
  /** The oxc `target` the VM needs: "hermes" (async lowered) or "esnext". */
  target?(): string;
}

declare global {
  // eslint-disable-next-line no-var
  var __stellaNative: StellaNative;
}

export const native = (): StellaNative => globalThis.__stellaNative;