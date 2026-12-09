import "./lib/natives";
import { installLoop, setTimeout, setInterval, clearTimeout, clearInterval, setImmediate, clearImmediate, setContextWrapper } from "./lib/timers";
import { bindContext, Worker } from "./lib/misc";
import { process } from "./lib/process";
import { Buffer } from "./lib/buffer";
import "./lib/web";
import { installIntl } from "./lib/intl";
import { createBun } from "./lib/bun";
import { N } from "./lib/natives";
import { format } from "./lib/util";
import { babelHelpers, stellaImport } from "./lib/helpers";
import { stellaAsync } from "./lib/misc";
import { builtinModules } from "./modules";
import { dispatchUncaught } from "./lib/uncaught";

/** Installs the globals the host expects (Node, Bun and web), in dependency order; app code runs after this. */
export function installHostGlobals() {
  const g = globalThis as Record<string, unknown>;
  installLoop();
  g.__stellaUncaught = dispatchUncaught;
  setContextWrapper(bindContext);
  Object.assign(g, { setTimeout, setInterval, clearTimeout, clearInterval, setImmediate, clearImmediate, process, Buffer, Worker, global: g, self: g });
  const write = (fd: 1 | 2) => (...args: unknown[]) => N.core.writeStd(fd, `${format(...args)}\n`);
  const counts = new Map<string, number>();
  g.console = {
    log: write(1), info: write(1), debug: write(1), trace: write(2), warn: write(2), error: write(2),
    dir: (v: unknown) => write(1)(v), table: write(1), group: write(1), groupEnd() {}, groupCollapsed: write(1), time() {}, timeEnd() {}, timeLog() {},
    assert: (ok: unknown, ...args: unknown[]) => { if (!ok) write(2)("Assertion failed:", ...args); },
    count: (label = "default") => { const n = (counts.get(label) ?? 0) + 1; counts.set(label, n); write(1)(`${label}: ${n}`); },
  };
  const origin = typeof N.core.timeOrigin === "function" ? (N.core.timeOrigin as () => number)() : N.core.timeOrigin;
  const marks = new Map<string, number>();
  g.performance = {
    now: () => N.core.now(), timeOrigin: origin, mark: (name: string) => void marks.set(name, N.core.now()),
    measure: (_name: string, start?: string) => ({ duration: N.core.now() - (start ? marks.get(start) ?? 0 : 0) }), getEntriesByName: () => [], clearMarks: () => marks.clear(), clearMeasures() {},
  };
  g.navigator = { userAgent: `Stella/1 (${N.core.info.platform}; Hermes)`, platform: N.core.info.platform, language: N.core.info.locale, languages: [N.core.info.locale], hardwareConcurrency: N.core.info.cpuCount, onLine: true };
  installIntl();
  g.babelHelpers = babelHelpers;
  g.__stellaAsync = stellaAsync;
  g.__stellaImport = stellaImport(builtinModules);
  g.__stellaBun = createBun();
  if (!("Bun" in g)) g.Bun = g.__stellaBun;
}
export { builtinModules };
export { setDynamicImport } from "./lib/helpers";