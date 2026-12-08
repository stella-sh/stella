// The native ABI (src/native.ts) implemented on Bun's own Node APIs, so the shims and real host code run under realBun.
import nfs from "node:fs";
import ncrypto from "node:crypto";
import nos from "node:os";
import ncp from "node:child_process";
import nnet from "node:net";
import ndns from "node:dns";
import nzlib from "node:zlib";
import { Database } from "bun:sqlite";
import type { StellaNative, StatArray, EventSink } from "../src/native";

const realProcess = globalThis.process, realBuffer = globalThis.Buffer, realPerformance = globalThis.performance, realSetInterval = globalThis.setInterval, realClearInterval = globalThis.clearInterval;
const realHeaders = globalThis.Headers, realResponse = globalThis.Response, realURL = globalThis.URL, realAbortController = globalThis.AbortController;
const realBun = (globalThis as unknown as Record<string, typeof Bun>)["Bun"]!;
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout, realSetImmediate = globalThis.setImmediate;
const realFetch = globalThis.fetch, RealWebSocket = globalThis.WebSocket, RealIntl = Intl;
const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const u8 = (d: Uint8Array | ArrayBuffer | string) => (typeof d === "string" ? realBuffer.from(d) : realBuffer.from(d instanceof ArrayBuffer ? new Uint8Array(d) : d));
const statArr = (s: nfs.Stats): StatArray => Float64Array.of(s.dev, s.ino, s.mode, s.nlink, s.uid, s.gid, s.rdev, s.size, s.blksize, s.blocks, s.atimeMs, s.mtimeMs, s.ctimeMs, s.birthtimeMs);
const kinds = (ents: nfs.Dirent[]) => Uint8Array.from(ents, (e) => (e.isFile() ? 1 : e.isDirectory() ? 2 : e.isSymbolicLink() ? 3 : 4));
let handles = 1;
const sinks: Record<string, EventSink> = {};
const emit = (ns: string, h: number, kind: string, ...a: unknown[]) => sinks[ns]?.(h, kind, ...a);
const t0 = realPerformance.now(), origin = realPerformance.timeOrigin;
let timer: ReturnType<typeof setTimeout> | undefined;
let onTimer = () => {}, onTick = () => {}, onDrain = () => {};
const P = fs_promises();
function fs_promises() { return nfs.promises; }

const RUNE_ROOT = new URL("../../desktop-rune", import.meta.url).pathname;
const ENGINE_EXE = realProcess.env.STELLA_RUNE_ENGINE_EXE || `${RUNE_ROOT}/engine/target/release/stella-engine`;
const transpilers = new Map<string, { child: ReturnType<typeof realBun.spawn>; next: number; pending: Map<number, (reply: { ok: boolean; modules?: unknown; error?: string }) => void> }>();
function transpilerFor(name: string) {
  let t = transpilers.get(name);
  if (t) return t;
  const child = realBun.spawn([ENGINE_EXE, "--transpile-server"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const made = { child, next: 0, pending: new Map<number, (reply: { ok: boolean; modules?: unknown; error?: string }) => void>() };
  transpilers.set(name, made);
  void (async () => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      rest += decoder.decode(chunk, { stream: true });
      for (let nl = rest.indexOf("\n"); nl >= 0; nl = rest.indexOf("\n")) {
        const line = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        if (!line) continue;
        const reply = JSON.parse(line) as { id: number; ok: boolean; modules?: unknown; error?: string };
        made.pending.get(reply.id)?.(reply);
        made.pending.delete(reply.id);
      }
    }
  })();
  return made;
}
const kernelConfig = () => {
  const repo = nfs.realpathSync(`${RUNE_ROOT}/../..`), rune = nfs.realpathSync(RUNE_ROOT);
  const forced = realProcess.env.STELLA_RUNE_UI_MODE;
  const mode = forced === "production" || forced === "development" ? forced : realProcess.env.STELLA_LAUNCHER === "1" ? "production" : "development";
  return { root: repo, entry: `${rune}/host/hermes-main.ts`, uiSrc: `${rune}/ui`, external: [], mode, envExpr: "(globalThis.__stellaViteEnv ?? {})", lazyProse: {}, target: "hermes" };
};
// Real Bun.serve, Bun.file and Bun.spawn trade in Bun's own Request/Response/streams, not the shims' web classes the
// host code uses here, and Bun's global is read-only: units see the shim Bun through a scope instead, as in the VM.
const bunScope = Object.create(null, { Bun: { get: () => (globalThis as { __stellaBun?: unknown }).__stellaBun, enumerable: true } }) as object;
const evalInBunScope = new Function("__stellaScope", "__stellaUnit", "with (__stellaScope) { return eval(__stellaUnit); }") as (scope: object, code: string) => unknown;
const IN_FD = Number(realProcess.env.STELLA_RUNE_BRIDGE_IN_FD ?? 0), OUT_FD = Number(realProcess.env.STELLA_RUNE_BRIDGE_OUT_FD ?? 1);

const buildOnce = (config: string, request: string): string => {
  const out = realBun.spawnSync([ENGINE_EXE, "--transpile-server"], { stdin: Buffer.from(`{"id":1,"config":${config},"modules":${request}}\n`), stdout: "pipe", stderr: "inherit" });
  const reply = out.stdout.toString().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: number; ok: boolean; modules?: unknown; error?: string }).find((r) => r.id === 1);
  if (!reply?.ok) throw new Error(reply?.error ?? "stella-transpile gave no build");
  return JSON.stringify(reply.modules);
};

export const testDouble: StellaNative = {
  rune: {
    send: (frame) => { const b = u8(frame); let off = 0; while (off < b.length) off += nfs.writeSync(OUT_FD, b, off, b.length - off); },
    listen: (fn) => {
      void (async () => {
        for await (const chunk of (IN_FD === 0 ? realBun.stdin.stream() : realBun.file(IN_FD).stream()) as ReadableStream<Uint8Array>) fn(chunk);
        realProcess.exit(0);
      })();
    },
  },
  transpile: {
    buildAsync: (name, config, request) => new Promise<string>((resolve, reject) => {
      const t = transpilerFor(name);
      const id = ++t.next;
      t.pending.set(id, (reply) => (reply.ok ? resolve(JSON.stringify(reply.modules)) : reject(new Error(reply.error))));
      (t.child.stdin as { write(s: string): void; flush(): void }).write(`{"id":${id},"config":${config},"modules":${request}}\n`);
      (t.child.stdin as { write(s: string): void; flush(): void }).flush();
    }),
    dispose: (name) => { transpilers.get(name)?.child.kill(); transpilers.delete(name); },
    build: (_name, config, request) => buildOnce(config, request),
    kernel: () => buildOnce(JSON.stringify(kernelConfig()), "{}"),
  },
  core: {
    now: () => realPerformance.now() - t0,
    timeOrigin: origin,
    info: { pid: realProcess.pid, ppid: realProcess.ppid, platform: realProcess.platform as "linux", arch: realProcess.arch as "x64", execPath: realProcess.execPath, argv: realProcess.argv, execArgv: [], uid: realProcess.getuid?.() ?? 0, gid: realProcess.getgid?.() ?? 0, hostname: nos.hostname(), homedir: nos.homedir(), tmpdir: nos.tmpdir(), username: nos.userInfo().username, shell: nos.userInfo().shell, osRelease: nos.release(), osType: nos.type(), osVersion: nos.version(), totalmem: nos.totalmem(), cpuCount: nos.availableParallelism(), cpuModel: nos.cpus()[0]?.model ?? "", versions: Object.fromEntries(Object.entries(realProcess.versions).map(([k, v]) => [k, String(v)])), timeZone: RealIntl.DateTimeFormat().resolvedOptions().timeZone, locale: RealIntl.DateTimeFormat().resolvedOptions().locale },
    env: () => Object.entries(realProcess.env).map(([k, v]) => `${k}=${v}`),
    setEnv: (k, v) => { if (v === null) delete realProcess.env[k]; else realProcess.env[k] = v; },
    cwd: () => realProcess.cwd(), chdir: (d) => realProcess.chdir(d),
    setTimer: (ms) => { if (timer) realClearTimeout(timer); timer = ms < 0 ? undefined : realSetTimeout(() => { timer = undefined; onTimer(); }, ms); },
    requestTick: () => void realSetImmediate(() => onTick()),
    setLoopSink: (sink) => { onTimer = () => sink(1); onTick = () => sink(2); onDrain = () => sink(3); },
    requestDrain: () => realProcess.nextTick(() => onDrain()),
    writeStd: (fd, d) => void (fd === 1 ? realProcess.stdout : realProcess.stderr).write(typeof d === "string" ? d : u8(d)),
    rss: () => realProcess.memoryUsage.rss(), memoryUsage: () => realProcess.memoryUsage(), cpuUsage: () => { const c = realProcess.cpuUsage(); return [c.user, c.system]; }, resourceUsage: () => realProcess.resourceUsage() as unknown as Record<string, number>,
    hrtime: () => realProcess.hrtime() as [number, number], kill: (pid, s) => void realProcess.kill(pid, s), exit: (c) => realProcess.exit(c),
    watchSignals: (names, sink) => { for (const n of names) realProcess.on(n as NodeJS.Signals, () => sink(n)); },
    loadUnit: (_key, url, code) => evalInBunScope(bunScope, `${typeof code === "string" ? code : new TextDecoder().decode(code)}\n//# sourceURL=${url}`),
    setPriority: (pid, p) => nos.setPriority(pid, p), getPriority: (pid) => nos.getPriority(pid), gc: () => realBun.gc(true), sleepSync: (ms) => realBun.sleepSync(ms),
    utf8Encode: (s) => ab(realBuffer.from(s, "utf8")), utf8Decode: (b, fatal) => new (globalThis as { TextDecoder: typeof TextDecoder }).TextDecoder("utf-8", { fatal: !!fatal }).decode(b instanceof ArrayBuffer ? new Uint8Array(b) : b),
  },
  fs: {
    stat: (p, follow, thr) => { try { return statArr(follow ? nfs.statSync(p) : nfs.lstatSync(p)); } catch (e) { if (!thr && (e as { code?: string }).code === "ENOENT") return undefined; throw e; } },
    statAsync: async (p, follow) => statArr(follow ? await P.stat(p) : await P.lstat(p)), fstat: (fd) => statArr(nfs.fstatSync(fd)),
    access: (p, m) => { try { nfs.accessSync(p, m); return true; } catch { return false; } }, accessCheck: (p, m) => nfs.accessSync(p, m), accessAsync: (p, m) => P.access(p, m),
    readFile: (p) => ab(nfs.readFileSync(p)), readFileUtf8: (p) => nfs.readFileSync(p, "utf8"),
    readFileAsync: async (p, utf8) => (utf8 ? P.readFile(p, "utf8") : ab(await P.readFile(p))),
    writeFile: (p, d, flags, mode) => nfs.writeFileSync(p, u8(d), { flag: flags as never, mode }), writeFileAsync: (p, d, flags, mode) => P.writeFile(p, u8(d), { flag: flags as never, mode }),
    open: (p, f, m) => nfs.openSync(p, f, m), openAsync: (p, f, m) => new Promise((res, rej) => nfs.open(p, f, m, (e, fd) => (e ? rej(e) : res(fd)))), close: (fd) => nfs.closeSync(fd), closeAsync: async (fd) => nfs.closeSync(fd),
    read: (fd, t, o, l, pos) => nfs.readSync(fd, t, o, l, pos < 0 ? null : pos), readAsync: async (fd, l, pos) => { const b = realBuffer.allocUnsafe(l); const n = nfs.readSync(fd, b, 0, l, pos < 0 ? null : pos); return ab(b.subarray(0, n)); },
    write: (fd, d, o, l, pos) => (typeof d === "string" ? nfs.writeSync(fd, d, pos < 0 ? null : pos) : nfs.writeSync(fd, u8(d), o, l, pos < 0 ? null : pos)),
    writeAsync: async (fd, d, o, l, pos) => (typeof d === "string" ? nfs.writeSync(fd, d, pos < 0 ? null : pos) : nfs.writeSync(fd, u8(d), o, l, pos < 0 ? null : pos)),
    writeAll: (fd, d, o, l, pos) => { let b = typeof d === "string" ? realBuffer.from(d) : u8(d).subarray(o, l < 0 ? undefined : o + l); let at = pos; while (b.length) { const n = nfs.writeSync(fd, b, 0, b.length, at < 0 ? null : at); if (n <= 0) throw Object.assign(new Error("EIO: short write"), { code: "EIO" }); b = b.subarray(n); if (at >= 0) at += n; } },
    writeAllAsync: async (fd, d, o, l, pos) => { let b = typeof d === "string" ? realBuffer.from(d) : u8(d).subarray(o, l < 0 ? undefined : o + l); let at = pos; while (b.length) { const n = nfs.writeSync(fd, b, 0, b.length, at < 0 ? null : at); if (n <= 0) throw Object.assign(new Error("EIO: short write"), { code: "EIO" }); b = b.subarray(n); if (at >= 0) at += n; } },
    fsync: (fd) => nfs.fsyncSync(fd), fsyncAsync: (fd) => new Promise((res, rej) => nfs.fsync(fd, (e) => (e ? rej(e) : res()))), ftruncate: (fd, l) => nfs.ftruncateSync(fd, l), fchmod: (fd, m) => nfs.fchmodSync(fd, m),
    mkdir: (p, r, m) => nfs.mkdirSync(p, { recursive: r, mode: m }), mkdirAsync: (p, r, m) => P.mkdir(p, { recursive: r, mode: m }), mkdtemp: (p) => nfs.mkdtempSync(p), mkdtempAsync: (p) => P.mkdtemp(p),
    readdir: (p, t) => { if (!t) return [nfs.readdirSync(p), null]; const e = nfs.readdirSync(p, { withFileTypes: true }); return [e.map((x) => x.name), kinds(e)]; },
    readdirAsync: async (p, t) => { if (!t) return [await P.readdir(p), null]; const e = await P.readdir(p, { withFileTypes: true }); return [e.map((x) => x.name), kinds(e)]; },
    rm: (p, r, f) => nfs.rmSync(p, { recursive: r, force: f }), rmAsync: (p, r, f) => P.rm(p, { recursive: r, force: f }), rmdir: (p) => nfs.rmdirSync(p), rmdirAsync: (p) => P.rmdir(p),
    unlink: (p) => nfs.unlinkSync(p), unlinkAsync: (p) => P.unlink(p), rename: (a, b) => nfs.renameSync(a, b), renameAsync: (a, b) => P.rename(a, b),
    copyFile: (a, b, f) => nfs.copyFileSync(a, b, f), copyFileAsync: (a, b, f) => P.copyFile(a, b, f), cpAsync: (a, b, r, f) => P.cp(a, b, { recursive: r, force: f }),
    link: (a, b) => nfs.linkSync(a, b), linkAsync: (a, b) => P.link(a, b), symlink: (a, b, t) => nfs.symlinkSync(a, b, t as nfs.symlink.Type), symlinkAsync: (a, b, t) => P.symlink(a, b, t as nfs.symlink.Type),
    readlink: (p) => nfs.readlinkSync(p), readlinkAsync: (p) => P.readlink(p), realpath: (p) => nfs.realpathSync(p), realpathAsync: (p) => P.realpath(p),
    chmod: (p, m) => nfs.chmodSync(p, m), chmodAsync: (p, m) => P.chmod(p, m), utimes: (p, a, m) => nfs.utimesSync(p, a / 1000, m / 1000), utimesAsync: (p, a, m) => P.utimes(p, a / 1000, m / 1000),
    watch: (p, recursive) => { const h = handles++; const w = nfs.watch(p, { recursive }, (ev, name) => emit("fs", h, ev, name)); w.on("error", (e: NodeJS.ErrnoException) => emit("fs", h, "error", e.code, e.message)); watchers.set(h, w); return h; },
    unwatch: (h) => { watchers.get(h)?.close(); watchers.delete(h); }, setSink: (s) => void (sinks.fs = s),
  },
  proc: {
    spawn: (o) => {
      const child = ncp.spawn(o.file, o.args, { cwd: o.cwd, env: o.env ? Object.fromEntries(o.env.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])) : realProcess.env, stdio: o.stdio as never, detached: o.detached, windowsHide: o.windowsHide });
      child.on("error", () => {});
      const h = handles++;
      if (child.pid === undefined) { const e = Object.assign(new Error(`spawn ${o.file} ENOENT`), { code: "ENOENT", errno: -2, syscall: `spawn ${o.file}`, path: o.file }); throw e; }
      children.set(h, child);
      child.stdout?.on("data", (d: Buffer) => emit("proc", h, "stdout", ab(d)));
      child.stderr?.on("data", (d: Buffer) => emit("proc", h, "stderr", ab(d)));
      child.stdout?.on("end", () => emit("proc", h, "end", "stdout"));
      child.stderr?.on("end", () => emit("proc", h, "end", "stderr"));
      child.on("message", (m) => emit("proc", h, "message", JSON.stringify(m)));
      child.on("disconnect", () => emit("proc", h, "disconnect"));
      child.on("exit", (code, sig) => emit("proc", h, "exit", code, sig));
      child.on("close", () => { children.delete(h); emit("proc", h, "close"); });
      return { handle: h, pid: child.pid, extra: o.stdio.slice(3).map((s, i) => (s === "pipe" ? attach(child.stdio[3 + i] as nnet.Socket) : null)) };
    },
    spawnSync: (o) => {
      const r = ncp.spawnSync(o.file, o.args, { cwd: o.cwd, env: o.env ? Object.fromEntries(o.env.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])) : realProcess.env, stdio: o.stdio as never, input: o.input === undefined ? undefined : u8(o.input), timeout: o.timeoutMs, maxBuffer: o.maxBuffer });
      const err = r.error as NodeJS.ErrnoException | undefined;
      return { pid: r.pid ?? 0, status: r.status, signal: r.signal, stdout: r.stdout ? ab(r.stdout as Buffer) : null, stderr: r.stderr ? ab(r.stderr as Buffer) : null, error: err ? { code: err.code ?? "", errno: err.errno ?? -1, syscall: err.syscall ?? "", message: err.message } : undefined };
    },
    writeStdin: (h, d) => new Promise((res, rej) => children.get(h)!.stdin!.write(u8(d), (e) => (e ? rej(e) : res()))),
    closeStdin: (h) => void children.get(h)?.stdin?.end(), sendIpc: (h, j) => void children.get(h)?.send(JSON.parse(j)), kill: (h, s) => children.get(h)?.kill(s as NodeJS.Signals) ?? false, setSink: (s) => void (sinks.proc = s),
    pause: (h, fd) => void (fd === 1 ? children.get(h)?.stdout : children.get(h)?.stderr)?.pause(), resume: (h, fd) => void (fd === 1 ? children.get(h)?.stdout : children.get(h)?.stderr)?.resume(), disconnect: (h) => { const c = children.get(h); if (c?.connected) c.disconnect(); },
  },
  net: {
    requestSync: (target, message, timeoutMs, until) => {
      const b64 = (d: Uint8Array | ArrayBuffer | string) => realBuffer.from(typeof d === "string" ? realBuffer.from(d) : u8(d)).toString("base64");
      const script = 'const s=require("node:net").connect(process.argv[1]);let c=false;const r=[];const u=process.argv[3]?Buffer.from(process.argv[3],"base64"):null;const done=(closed,to)=>{process.stdout.write(JSON.stringify({c,r:Buffer.concat(r).toString("base64"),closed,to}));process.exit(0)};setTimeout(()=>done(false,true),Number(process.argv[4]));s.on("connect",()=>{c=true;s.end(Buffer.from(process.argv[2],"base64"))});s.on("data",(d)=>{r.push(d);if(u&&Buffer.concat(r).includes(u))done(false,false)});s.on("close",()=>done(c,false));s.on("error",()=>{});';
      const out = realBun.spawnSync([realProcess.execPath, "-e", script, target, b64(message), until ? b64(until) : "", String(timeoutMs)], { env: { ...realProcess.env, BUN_BE_BUN: "1" } }).stdout.toString();
      const o = JSON.parse(out || '{"c":false,"r":"","closed":false,"to":true}') as { c: boolean; r: string; closed: boolean; to: boolean };
      return { connected: o.c, reply: ab(realBuffer.from(o.r, "base64")), closed: o.closed, timedOut: o.to };
    },
    connect: (t) => { const s = t.path ? nnet.createConnection(t.path) : nnet.createConnection(t.port!, t.host!); const h = attach(s); s.once("connect", () => emit("net", h, "connect", s.remoteAddress, s.remotePort)); return h; },
    listen: (t) => { const h = handles++; const srv = nnet.createServer((s) => emit("net", h, "connection", attach(s), s.remoteAddress, s.remotePort)); servers.set(h, srv); if (t.path) srv.listen(t.path); else srv.listen(t.port ?? 0, t.host); const a = srv.address(); return { handle: h, port: typeof a === "object" && a ? a.port : 0, address: typeof a === "string" ? a : a?.address ?? "" }; },
    adopt: (fd) => attach(new nnet.Socket({ fd })),
    write: (h, d) => new Promise((res, rej) => sockets.get(h)!.write(u8(d), (e) => (e ? rej(e) : res()))), end: (h) => void sockets.get(h)?.end(), destroy: (h) => void sockets.get(h)?.destroy(),
    pause: (h) => void sockets.get(h)?.pause(), resume: (h) => void sockets.get(h)?.resume(), setNoDelay: (h, on) => void sockets.get(h)?.setNoDelay(on),
    closeServer: (h) => { servers.get(h)?.close(); servers.delete(h); }, setSink: (s) => void (sinks.net = s),
    lookup: (host, family) => ndns.promises.lookup(host, { family, all: true }) as Promise<Array<{ address: string; family: 4 | 6 }>>,
  },
  http: {
    serve: (o) => { const h = handles++; const srv = realBun.serve({ hostname: o.host, port: o.port, fetch: (req) => new Promise<Response>(async (resolve) => { const id = handles++; pendingHttp.set(id, resolve); const headers: string[] = []; req.headers.forEach((v, k) => headers.push(k, v)); emit("http", h, "request", { id, method: req.method, url: new realURL(req.url).pathname + new realURL(req.url).search, headers, body: req.body ? await req.arrayBuffer() : null, remoteAddress: "127.0.0.1", upgrade: false }); }) }); httpServers.set(h, srv); return { handle: h, port: srv.port! }; },
    respond: (id, status, headers, body) => { const hs = new realHeaders(); for (let i = 0; i < headers.length; i += 2) hs.append(headers[i]!, headers[i + 1]!); pendingHttp.get(id)?.(new realResponse(body === null ? null : u8(body as Uint8Array), { status, headers: hs })); pendingHttp.delete(id); },
    respondHead: () => { throw new Error("test double: streaming responses not implemented"); }, respondChunk: async () => {}, respondEnd: () => {}, upgrade: () => { throw new Error("test double: upgrade not implemented"); },
    close: (h, force) => { const srv = httpServers.get(h); httpServers.delete(h); if (srv) void srv.stop(!!force).then(() => emit("http", h, "closed")); }, destroy: (id) => { pendingHttp.get(id)?.(new realResponse(null, { status: 400 })); pendingHttp.delete(id); }, setSink: (s) => void (sinks.http = s),
  },
  fetch: {
    start: (r) => {
      const h = handles++; const ctl = new realAbortController(); fetchCtl.set(h, ctl);
      realFetch(r.url, { method: r.method, headers: Object.fromEntries(Array.from({ length: r.headers.length / 2 }, (_, i) => [r.headers[2 * i]!, r.headers[2 * i + 1]!])), body: r.bodyFile ? realBun.file(r.bodyFile) : r.body == null ? undefined : u8(r.body as Uint8Array), redirect: r.redirect, signal: ctl.signal, decompress: r.decompress } as RequestInit)
        .then(async (res) => { const hs: string[] = []; res.headers.forEach((v, k) => hs.push(k, v)); emit("fetch", h, "head", res.status, res.statusText, hs, res.redirected ? res.url : null); if (res.body) for await (const c of res.body) emit("fetch", h, "body", ab(c)); emit("fetch", h, "end"); fetchCtl.delete(h); })
        .catch((e: Error & { code?: string }) => { emit("fetch", h, "error", e.code ?? e.name, e.message); fetchCtl.delete(h); });
      return h;
    },
    sendBody: async () => { throw new Error("test double: streaming request bodies not implemented"); }, endBody: () => {}, collect: () => {}, pause: () => {}, resume: () => {}, abort: (h) => fetchCtl.get(h)?.abort(), setSink: (s) => void (sinks.fetch = s),
  },
  ws: {
    terminate: (h) => { const ws = wss.get(h) as unknown as { terminate?: () => void; close(): void } | undefined; if (ws?.terminate) ws.terminate(); else ws?.close(); },
    open: (url, protocols, headers) => { const h = handles++; const ws = new RealWebSocket(url, { protocols, headers: Object.fromEntries(Array.from({ length: headers.length / 2 }, (_, i) => [headers[2 * i]!, headers[2 * i + 1]!])) } as never); ws.binaryType = "arraybuffer"; wss.set(h, ws);
      ws.onopen = () => emit("ws", h, "open", ws.protocol, ws.extensions); ws.onmessage = (e) => { const k = wsKeep.get(h); if (k) { if (k.silent) k.deliver = true; k.heard(); } if (k && k.pong !== null && k.pong === e.data && !k.deliver) return; if (k && k.pong === e.data) k.deliver = false; const reply = wsReplies.get(h)?.get(e.data as string); if (typeof e.data === "string" && reply !== undefined) { ws.send(reply); return; } emit("ws", h, "message", e.data); }; ws.onerror = () => emit("ws", h, "error", "error"); ws.onclose = (e) => { wsKeep.get(h)?.stop(); wsKeep.delete(h); wss.delete(h); emit("ws", h, "close", e.code, e.reason, e.wasClean); }; return h; },
    send: (h, d) => { const k = wsKeep.get(h); if (k && d === k.text) k.deliver = true; return wss.get(h)?.send(typeof d === "string" ? d : u8(d as Uint8Array)); }, close: (h, c, r) => wss.get(h)?.close(c, r), bufferedAmount: (h) => wss.get(h)?.bufferedAmount ?? 0,
    keepalive: (h, ms, text, pong, silenceMs) => {
      wsKeep.get(h)?.stop(); wsKeep.delete(h);
      if (!ms) return;
      const tick = realSetInterval(() => wss.get(h)?.send(text), ms);
      let silent: ReturnType<typeof realSetTimeout> | undefined;
      const arm = () => { const k = wsKeep.get(h); if (k) k.silent = false; if (silent) realClearTimeout(silent); if (silenceMs) silent = realSetTimeout(() => { silent = undefined; const s = wsKeep.get(h); if (s) s.silent = true; emit("ws", h, "silent"); }, silenceMs); };
      arm();
      wsKeep.set(h, { text, pong: pong ?? null, deliver: false, silent: false, heard: arm, stop: () => { realClearInterval(tick); if (silent) realClearTimeout(silent); } });
    },
    autoReply: (h, request, response) => { const m = wsReplies.get(h) ?? new Map<string, string>(); if (response === null) m.delete(request); else m.set(request, response); wsReplies.set(h, m); }, setSink: (s) => void (sinks.ws = s),
  },
  crypto: {
    wyhash: (d, seed) => BigInt.asIntN(64, BigInt(Bun.hash(typeof d === "string" ? d : u8(d), seed ?? 0))),
    fillRandom: (t) => void ncrypto.randomFillSync(t), hash: (a, d) => ab(ncrypto.createHash(a === "blake3" ? "sha256" : a).update(u8(d)).digest()),
    hashCreate: (a) => { const h = handles++; hashes.set(h, ncrypto.createHash(a)); return h; }, hmacCreate: (a, k) => { const h = handles++; hashes.set(h, ncrypto.createHmac(a, u8(k))); return h; },
    hashUpdate: (h, d) => void hashes.get(h)!.update(u8(d)), hashDigest: (h) => { const x = hashes.get(h)!; hashes.delete(h); return ab(x.digest()); },
    hashCopy: (h) => { const n = handles++; hashes.set(n, (hashes.get(h) as ncrypto.Hash).copy()); return n; },
    pbkdf2: (p, s, i, l, d) => ab(ncrypto.pbkdf2Sync(u8(p), u8(s), i, l, d)), pbkdf2Async: async (p, s, i, l, d) => ab(ncrypto.pbkdf2Sync(u8(p), u8(s), i, l, d)),
    cipher: (alg, enc, key, iv, data, aad, tag, padding) => { const c = (enc ? ncrypto.createCipheriv : ncrypto.createDecipheriv)(alg, u8(key), u8(iv)) as ncrypto.CipherGCM & ncrypto.DecipherGCM; if (aad) c.setAAD(u8(aad)); if (tag) c.setAuthTag(u8(tag)); c.setAutoPadding(padding); const out = realBuffer.concat([c.update(u8(data)), c.final()]); return { data: ab(out), tag: enc && alg.includes("gcm") ? ab(c.getAuthTag()) : null }; },
    keyImport: (format, kind, data, _alg) => { const h = handles++; const key = typeof data === "string" ? data : u8(data); keys.set(h, kind === "secret" ? ncrypto.createSecretKey(key as Buffer) : kind === "private" ? ncrypto.createPrivateKey(format === "jwk" ? { key: JSON.parse(data as string), format: "jwk" } : { key, format: format === "pem" ? "pem" : "der", type: format === "pkcs8" || format === "der" ? "pkcs8" : undefined } as never) : ncrypto.createPublicKey(format === "jwk" ? { key: JSON.parse(data as string), format: "jwk" } : { key, format: format === "pem" ? "pem" : "der", type: format === "spki" || format === "der" ? "spki" : undefined } as never)); return h; },
    keyExport: (k, format) => { const key = keys.get(k)!; if (format === "raw") return ab(key.export() as Buffer); if (format === "jwk") return JSON.stringify(key.export({ format: "jwk" })); const r = key.export({ format: format === "pem" ? "pem" : "der", type: key.type === "private" ? "pkcs8" : "spki" } as never); return typeof r === "string" ? r : ab(r as Buffer); },
    keyInfo: (k) => { const key = keys.get(k)!; return { type: key.type as "public", asymmetricKeyType: key.asymmetricKeyType ?? null, namedCurve: (key.asymmetricKeyDetails?.namedCurve as string) ?? null, modulusLength: key.asymmetricKeyDetails?.modulusLength ?? null, size: key.symmetricKeySize ?? 0 }; },
    keyPublic: (k) => { const h = handles++; keys.set(h, ncrypto.createPublicKey(keys.get(k)!)); return h; },
    keyGenerate: (type, o) => { const r = type.startsWith("ec-") ? ncrypto.generateKeyPairSync("ec", { namedCurve: type === "ec-p256" ? "prime256v1" : "secp384r1" }) : ncrypto.generateKeyPairSync(type as "ed25519", o as never); const a = handles++, b = handles++; keys.set(a, r.publicKey); keys.set(b, r.privateKey); return [a, b]; },
    keyFree: (k) => void keys.delete(k),
    sign: (d, k, data, enc) => ab(ncrypto.sign(d, u8(data), { key: keys.get(k)!, dsaEncoding: enc })), verify: (d, k, data, sig, enc) => ncrypto.verify(d, u8(data), { key: keys.get(k)!, dsaEncoding: enc }, u8(sig)),
    ecdh: (a, b) => ab(ncrypto.diffieHellman({ privateKey: keys.get(a)!, publicKey: keys.get(b)! })), hkdf: (d, ikm, salt, info, l) => ncrypto.hkdfSync(d, u8(ikm), u8(salt), u8(info), l) as ArrayBuffer,
    ed25519Public: () => { throw new Error("test double: the curves live in @noble under Bun"); }, ed25519Sign: () => { throw new Error("test double"); }, ed25519Verify: () => { throw new Error("test double"); },
    x25519: () => { throw new Error("test double"); }, p256Public: () => { throw new Error("test double"); }, p256Sign: () => { throw new Error("test double"); }, p256Verify: () => { throw new Error("test double"); },
    mldsaKeygen: () => { throw new Error("test double: ML-DSA lives in @noble under Bun"); }, mldsaSign: () => { throw new Error("test double"); }, mldsaVerify: () => { throw new Error("test double"); },
    mlkemKeygen: () => { throw new Error("test double"); }, mlkemEncapsulate: () => { throw new Error("test double"); }, mlkemDecapsulate: () => { throw new Error("test double"); },
    xwingKeygen: () => { throw new Error("test double"); }, xwingEncapsulate: () => { throw new Error("test double"); }, xwingDecapsulate: () => { throw new Error("test double"); },
  },
  zlib: {
    process: (k, d, level) => ab(zlibSync[k](u8(d), level < 0 ? {} : { level })), processAsync: async (k, d, level) => ab(zlibSync[k](u8(d), level < 0 ? {} : { level })),
    create: (k, level) => { const h = handles++; const s = zlibStream[k](level < 0 ? {} : { level }); const out: Buffer[] = []; s.on("data", (c: Buffer) => out.push(c)); zstreams.set(h, { s, out }); return h; },
    push: (h, d, final) => { const z = zstreams.get(h)!; z.s.write(u8(d)); if (final) { z.s.end(); } z.s.flush?.(); const r = realBuffer.concat(z.out); z.out.length = 0; if (final) zstreams.delete(h); return ab(r); },
    pull: () => new ArrayBuffer(0), free: (h) => void zstreams.delete(h), crc32: (d, init) => nzlib.crc32(u8(d), init),
  },
  sqlite: {
    open: (p, ro, create) => { const h = handles++; dbs.set(h, new Database(p, { readonly: ro, create, strict: true })); return h; }, close: (h) => { dbs.get(h)?.close(); dbs.delete(h); },
    exec: (h, sql) => void dbs.get(h)!.run(sql), prepare: (h, sql) => { const s = handles++; stmts.set(s, dbs.get(h)!.prepare(sql)); return s; }, finalize: (s) => { stmts.get(s)?.finalize(); stmts.delete(s); },
    columns: (s) => stmts.get(s)!.columnNames, run: (s, p) => { const r = stmts.get(s)!.run(...bind(p)); return { changes: r.changes, lastInsertRowid: r.lastInsertRowid }; },
    all: (s, p, arrays) => (arrays ? stmts.get(s)!.values(...bind(p)) : stmts.get(s)!.all(...bind(p))), get: (s, p, arrays) => (arrays ? stmts.get(s)!.values(...bind(p))[0] : stmts.get(s)!.get(...bind(p))), inTransaction: (h) => dbs.get(h)!.inTransaction,
    laneOpen: () => { const h = handles++; lanes.set(h, new Map()); return h; },
    laneRequest: async (lane, dbId, op, text, params, acp) => {
      const conns = lanes.get(lane);
      if (!conns) throw new Error("SQLite database is closed");
      if (op === "open") { conns.get(dbId)?.close(); const db = new Database(text!, { create: true, strict: true }); db.run("PRAGMA journal_mode = WAL"); if (acp !== null) db.run(`PRAGMA wal_autocheckpoint = ${acp}`); conns.set(dbId, db); return undefined; }
      if (op === "close") { conns.get(dbId)?.close(); conns.delete(dbId); return undefined; }
      const db = conns.get(dbId);
      if (!db) throw new Error("SQLite database is closed");
      const args = (params ?? []) as never[];
      if (op === "exec") return void db.run(text!);
      if (op === "run") return void db.query(text!).run(...args);
      if (op === "runCounted") return Number(db.query(text!).run(...args).changes);
      if (op === "get") return db.query(text!).get(...args) ?? undefined;
      return db.query(text!).all(...args);
    },
    checkpointOffThread: () => handles++, checkpointRelease: () => {},
    laneClose: (lane) => { for (const db of lanes.get(lane)?.values() ?? []) db.close(); lanes.delete(lane); },
  },
  image: { probe: () => null, transformAsync: async () => { throw new Error("test double: image not implemented"); }, transform: () => { throw new Error("test double: image not implemented"); }, decodeRgba: () => { throw new Error("test double"); }, encodeRgba: () => { throw new Error("test double"); }, renderGradientAsync: async () => { throw new Error("test double: gradient not implemented"); } },
  markdown: { inlineText: () => { throw new Error("test double: markdown not implemented"); }, plainText: () => { throw new Error("test double: markdown not implemented"); } },
  intl: {
    create: (kind, locales, options) => { const h = handles++; intls.set(h, new (RealIntl as unknown as Record<string, new (l: string[], o: unknown) => unknown>)[kind]!(locales, JSON.parse(options))); return h; },
    resolved: (h) => JSON.stringify((intls.get(h) as Intl.DateTimeFormat).resolvedOptions()),
    format: (h, v, unit) => { const f = intls.get(h) as { format(...a: unknown[]): string }; return unit ? f.format(v, unit) : f.format(v); },
    formatToParts: (h, v, unit) => (intls.get(h) as { formatToParts(...a: unknown[]): Array<{ type: string; value: string }> }).formatToParts(...(unit ? [v, unit] : [v])).flatMap((p) => [p.type, p.value]),
    formatRange: (h, a, b) => (intls.get(h) as Intl.DateTimeFormat).formatRange(a, b), select: (h, n) => (intls.get(h) as Intl.PluralRules).select(n), compare: (h, a, b) => (intls.get(h) as Intl.Collator).compare(a, b),
    segment: (h, text) => Int32Array.from([...(intls.get(h) as Intl.Segmenter).segment(text)].map((s) => s.index).concat(text.length)),
    canonicalize: (l) => RealIntl.getCanonicalLocales(l), supported: (k, l) => (RealIntl as unknown as Record<string, { supportedLocalesOf(l: string[]): string[] }>)[k]!.supportedLocalesOf(l),
    zoneOffset: () => 0, free: (h) => void intls.delete(h),
  },
  worker: { spawn: () => { throw new Error("test double: workers not implemented"); }, post: () => {}, terminate: () => {}, setSink: (s) => void (sinks.worker = s), setBoot: () => {} },
  platform: { systemFontFamily: () => null, systemIdleSeconds: () => 0, mediaAccess: () => "unknown", requestMediaAccess: async () => false, defaultAudioOutput: () => null, protectData: () => { throw new Error("windows only"); }, unprotectData: () => { throw new Error("windows only"); }, registryString: () => null, workArea: () => ({ x: 0, y: 0, width: 0, height: 0, dpi: 96, screenWidth: 0, screenHeight: 0 }), firstPipeInstance: () => { throw new Error("windows only"); }, isProcessorFeaturePresent: () => false, processImagePath: () => null },
};
const watchers = new Map<number, nfs.FSWatcher>();
const children = new Map<number, ncp.ChildProcess>();
const sockets = new Map<number, nnet.Socket>();
const servers = new Map<number, nnet.Server>();
const httpServers = new Map<number, ReturnType<typeof realBun.serve>>();
const pendingHttp = new Map<number, (r: Response) => void>();
const fetchCtl = new Map<number, AbortController>();
const wss = new Map<number, WebSocket>();
const wsKeep = new Map<number, { text: string; pong: string | null; deliver: boolean; silent: boolean; heard: () => void; stop: () => void }>();
const wsReplies = new Map<number, Map<string, string>>();
const hashes = new Map<number, ncrypto.Hash | ncrypto.Hmac>();
const keys = new Map<number, ncrypto.KeyObject>();
const zstreams = new Map<number, { s: nzlib.Inflate & { flush?: () => void }; out: Buffer[] }>();
const dbs = new Map<number, Database>();
const lanes = new Map<number, Map<number, Database>>();
const stmts = new Map<number, ReturnType<Database["prepare"]>>();
const intls = new Map<number, unknown>();
const bind = (p: unknown): never[] => (p === null ? [] : Array.isArray(p) ? (p as never[]) : [Object.fromEntries(Object.entries(p as object).map(([k, v]) => [/^[$:@]/.test(k) ? k : `$${k}`, v]))] as never[]);
const zlibSync = { deflate: nzlib.deflateSync, deflateRaw: nzlib.deflateRawSync, gzip: nzlib.gzipSync, inflate: nzlib.inflateSync, inflateRaw: nzlib.inflateRawSync, gunzip: nzlib.gunzipSync, brotliCompress: nzlib.brotliCompressSync, brotliDecompress: nzlib.brotliDecompressSync } as Record<string, (b: Buffer, o: object) => Buffer>;
const zlibStream = { deflate: nzlib.createDeflate, deflateRaw: nzlib.createDeflateRaw, gzip: nzlib.createGzip, inflate: nzlib.createInflate, inflateRaw: nzlib.createInflateRaw, gunzip: nzlib.createGunzip, brotliCompress: nzlib.createBrotliCompress, brotliDecompress: nzlib.createBrotliDecompress } as unknown as Record<string, (o: object) => nzlib.Inflate>;
function attach(s: nnet.Socket) { const h = handles++; sockets.set(h, s); s.on("data", (d) => emit("net", h, "data", ab(d as Buffer))); s.on("end", () => emit("net", h, "end")); s.on("error", (e: NodeJS.ErrnoException) => emit("net", h, "error", e.code, e.message)); s.on("close", (had) => { sockets.delete(h); emit("net", h, "close", had); }); return h; }
