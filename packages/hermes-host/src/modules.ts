import * as fs from "./lib/fs";
import path, * as pathNs from "./lib/path";
import * as os from "./lib/os";
import * as util from "./lib/util";
import * as url from "./lib/url";
import * as buffer from "./lib/buffer";
import * as crypto from "./lib/crypto";
import * as cp from "./lib/child_process";
import * as net from "./lib/net";
import * as stream from "./lib/stream";
import events from "./lib/events";
import * as timers from "./lib/timers";
import { process } from "./lib/process";
import { http, https, WebSocketServer } from "./lib/bun";
import { nobleModules } from "./lib/noble";
import { zlib, Database, DatabaseSync, AsyncLocalStorage, AsyncResource, dns, createInterface, workerThreads, ffi, StringDecoder } from "./lib/misc";

const withDefault = <T extends object>(ns: T, def?: unknown) => ({ ...ns, default: def ?? ns });
const timersNs = { setTimeout: timers.setTimeout, setInterval: timers.setInterval, setImmediate: timers.setImmediate, clearTimeout: timers.clearTimeout, clearInterval: timers.clearInterval, clearImmediate: timers.clearImmediate };

/**
 * Every builtin specifier the host's code imports, and what it resolves to under Hermes. T2c's module
 * pipeline maps `node:x`, bare `x` and `bun:x` through this table; anything absent is not available.
 */
export const builtinModules: Record<string, unknown> = {
  fs: withDefault(fs, fs.default), "fs/promises": withDefault(fs.promises), path: { ...pathNs, default: path }, "path/posix": pathNs.posix, "path/win32": pathNs.win32,
  os: withDefault(os, os.default), util: withDefault(util, util.default), url: withDefault(url, url.default), buffer: withDefault(buffer, buffer.default),
  crypto: withDefault(crypto, crypto.default), child_process: withDefault(cp, cp.default), net: withDefault(net, net.default), stream: withDefault(stream, stream.default),
  "stream/promises": withDefault(stream.promises), events: Object.assign(events, { default: events }), timers: withDefault(timersNs), "timers/promises": withDefault(timers.promises),
  process: withDefault(process), http: withDefault(http), https: withDefault(https), zlib: withDefault(zlib),
  sqlite: withDefault({ DatabaseSync }), "bun:sqlite": withDefault({ Database }, Database), async_hooks: withDefault({ AsyncLocalStorage, AsyncResource }),
  dns: withDefault(dns), "dns/promises": withDefault(dns.promises), readline: withDefault({ createInterface }), worker_threads: withDefault(workerThreads),
  "bun:ffi": ffi, string_decoder: withDefault({ StringDecoder }), console: withDefault({ Console: class { constructor() { return globalThis.console; } } }),
  module: withDefault({ createRequire: (from: string) => {
    const made = (globalThis as { __stellaCreateRequire?: (f: string) => unknown }).__stellaCreateRequire;
    if (made) return made(String(from));
    return (spec: string) => {
      const builtins = (globalThis as { __stellaBuiltins?: Record<string, unknown> }).__stellaBuiltins ?? {};
      const found = builtins[spec] ?? builtins[String(spec).replace(/^node:/, "")];
      if (found !== undefined) return found;
      throw Object.assign(new Error(`Cannot find module '${spec}' from '${from}': a worker VM loads only builtins and what its entry imports statically`), { code: "MODULE_NOT_FOUND" });
    };
  }, builtinModules: [] as string[], syncBuiltinESMExports() {} }),
};
const late: Record<string, () => unknown> = {
  bun: () => withDefault((globalThis as unknown as { __stellaBun?: object; Bun: object }).__stellaBun ?? (globalThis as unknown as { Bun: object }).Bun),
  perf_hooks: () => withDefault({ performance: globalThis.performance }),
  ws: () => withDefault({ WebSocket: globalThis.WebSocket, WebSocketServer, Server: WebSocketServer }, globalThis.WebSocket),
  undici: () => withDefault({ fetch: globalThis.fetch, EnvHttpProxyAgent: class {}, setGlobalDispatcher() {}, Agent: class {}, ProxyAgent: class {} }),
};
for (const [key, make] of Object.entries(late)) Object.defineProperty(builtinModules, key, { get: make, enumerable: true });
for (const key of Object.keys(builtinModules)) if (!key.includes(":") && !(key in late && key !== "perf_hooks")) Object.defineProperty(builtinModules, `node:${key}`, Object.getOwnPropertyDescriptor(builtinModules, key)!);
for (const [spec, ns] of Object.entries(nobleModules)) builtinModules[spec] = builtinModules[spec.slice(0, -3)] = ns;
