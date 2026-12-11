import { WATCH_STATE_MAX_BYTES } from "@stella/contracts/backend/schedules";
import { sha256Hex } from "../hash.js";

const RUN_TIMEOUT_MS = 30_000;
const CPU_MS = 10_000;
const SUBREQUESTS = 50;
const FOUND_MAX_CHARS = 4_000;
const ERROR_MAX_CHARS = 1_000;
/** Scripts beyond this many UTF-8 bytes go into more than one shared worker. */
const BUNDLE_MAX_BYTES = 4_000_000;
const COMPATIBILITY_DATE = "2026-07-22";

/**
 * Runs one check, its own request with its own CPU and subrequest limits, whichever worker it is in. A script's
 * failure comes back as `{ ok: false }`; only the worker itself breaking (the CPU limit, memory, a load failure)
 * fails the request.
 */
const runCheck = `const text = (value) => (typeof value === "string" ? value.trim() : "");
const answer = (body) => new Answer(stringify(body), { headers: { "content-type": "application/json" } });
const run = async (input, load) => {
  if (!load) return answer({ ok: false, notRun: true, error: "This watch isn't in this worker." });
  try {
    const check = (await load()).default;
    if (typeof check !== "function") throw new Error("The watch script must export a default function.");
    if (input.loadOnly) return answer({ ok: true, found: "", state: input.state ?? null });
    const out = (await check({ state: input.state ?? null, ...(input.event ? { event: input.event } : {}) })) ?? {};
    return answer({
      ok: true,
      found: text(out.found),
      state: "state" in out ? (out.state ?? null) : (input.state ?? null),
    });
  } catch (error) {
    const message = error && error.stack ? String(error.stack) : String(error);
    const hardened = HARDENED && error instanceof TypeError && HARDENED_ERROR.test(String(error.message));
    return answer({ ok: false, error: message, ...(hardened ? { hardened: true } : {}) });
  }
};
`;

/** One watch alone in its worker: a script being tried before it is saved, or one that broke a shared worker. */
const SOLO_HARNESS = `const Answer = Response;
const stringify = JSON.stringify;
const HARDENED = false;
const HARDENED_ERROR = /$^/;
${runCheck}
export default {
  async fetch(request) {
    return run(await request.json(), () => import("./check.js"));
  },
};
`;

/**
 * Before any script loads, everything the scripts in a shared worker could reach in common (the global scope, every
 * built-in, its prototypes and functions) is frozen, so no script can change what another one sees: a shim or a
 * patched built-in throws in the script that tried it instead. A plain object or error a script makes can still
 * set its own `toString`, `name`, `message` and the like, which would otherwise hit the frozen prototype's
 * property. A script that trips over the freeze moves to a worker of its own (`hardened` in its answer).
 */
const HARDEN = String.raw`(() => {
  const roots = [];
  const proto = (value) => { try { return Object.getPrototypeOf(value); } catch { return undefined; } };
  // Built-ins no global names directly.
  roots.push(
    proto(async function () {}), proto(function* () {}), proto(async function* () {}),
    proto(proto([][Symbol.iterator]())), proto([][Symbol.iterator]()), proto(new Map()[Symbol.iterator]()),
    proto(new Set()[Symbol.iterator]()), proto(""[Symbol.iterator]()), proto(/x/[Symbol.matchAll]("x")),
    proto(proto((async function* () {})())),
  );
  try { roots.push(Object.getOwnPropertyDescriptor(Function.prototype, "caller")?.get); } catch {}
  // Overridable on objects scripts make: the setter defines the property on that object, never on the shared one.
  const tame = (target, names) => {
    for (const key of names ?? Reflect.ownKeys(target)) {
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (!desc || !("value" in desc) || !desc.writable || !desc.configurable) continue;
      const value = desc.value;
      try {
        Object.defineProperty(target, key, {
          get() { return value; },
          set(next) {
            if (this === target) throw new TypeError("Cannot assign to read only property '" + String(key) + "' shared by every watch");
            Object.defineProperty(this, key, { value: next, writable: true, enumerable: true, configurable: true });
          },
          enumerable: desc.enumerable,
          configurable: false,
        });
      } catch {}
    }
  };
  tame(Object.prototype);
  tame(Function.prototype, ["toString", "constructor"]);
  for (const error of [Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError, globalThis.AggregateError]) {
    if (error) tame(error.prototype);
  }
  // Libraries set this for longer stacks; on a shared Error it would reach every script, so it is ignored.
  try {
    let limit = Error.stackTraceLimit;
    Object.defineProperty(Error, "stackTraceLimit", { get() { return limit; }, set() {}, configurable: false });
  } catch {}
  // Globals that live on the global scope's prototype become fixed properties of the global scope itself.
  const names = new Set();
  for (let at = globalThis; at && at !== Object.prototype; at = proto(at)) {
    for (const key of Reflect.ownKeys(at)) names.add(key);
  }
  for (const key of names) {
    try {
      const own = Object.getOwnPropertyDescriptor(globalThis, key);
      if (own && !own.configurable) continue;
      if (own && !("value" in own)) {
        Object.defineProperty(globalThis, key, { ...own, configurable: false });
        continue;
      }
      Object.defineProperty(globalThis, key, { value: globalThis[key], writable: false, enumerable: own ? own.enumerable : false, configurable: false });
    } catch {}
  }
  roots.push(globalThis);
  const seen = new WeakSet();
  const stack = roots;
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || (typeof value !== "object" && typeof value !== "function") || seen.has(value)) continue;
    seen.add(value);
    stack.push(proto(value));
    let keys = [];
    try { keys = Reflect.ownKeys(value); } catch {}
    for (const key of keys) {
      let desc;
      try { desc = Object.getOwnPropertyDescriptor(value, key); } catch { continue; }
      if (!desc) continue;
      if ("value" in desc) stack.push(desc.value);
      else stack.push(desc.get, desc.set);
    }
    try { Object.freeze(value); } catch {}
  }
})();`;

/** What a script that changed something shared gets thrown at it. */
const HARDENED_ERROR = String.raw`/read[- ]only|not extensible|Cannot redefine|Cannot delete|Cannot add property|Cannot define property|shared by every watch/i`;

/**
 * `modules` names each script's module: names only the parent knows, so a script can't import another one. `token`
 * must come with every check, so a script that imports this module can't call another script's check either.
 */
const sharedHarness = (modules: ReadonlyArray<readonly [string, string]>, token: string): string => `const Answer = Response;
const stringify = JSON.stringify;
const HARDENED = true;
const HARDENED_ERROR = ${HARDENED_ERROR};
try {
${HARDEN}
} catch (error) {
  console.log(JSON.stringify({ event: "watch_harden_failed", error: String(error) }));
}
const TOKEN = ${JSON.stringify(token)};
const loaders = {
${modules.map(([id, name]) => `  ${JSON.stringify(id)}: () => import("./w/${name}.js"),`).join("\n")}
};
${runCheck}
export default {
  async fetch(request) {
    if (request.headers.get("x-watch-token") !== TOKEN) return new Response("Not found", { status: 404 });
    const input = await request.json();
    return run(input, Object.hasOwn(loaders, input.id) ? loaders[input.id] : null);
  },
};
`;

/** Stands in for a shared worker whose scripts changed while it loaded: it runs nothing, so the check can go alone. */
const NOT_RUN_HARNESS = `export default {
  fetch() {
    return new Response(JSON.stringify({ ok: false, notRun: true, error: "A watch script changed while its worker was loading." }), {
      headers: { "content-type": "application/json" },
    });
  },
};
`;

const TEXT_ENCODER = new TextEncoder();
const HEX_TABLE = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"));

const hexPrefix = (bytes: Uint8Array, byteCount: number): string => {
  let out = "";
  const end = Math.min(bytes.length, byteCount);
  for (let index = 0; index < end; index += 1) out += HEX_TABLE[bytes[index]!]!;
  return out;
};

/** Bounded exact-string memo for script revisions: an unchanged script skips UTF-8 encoding and SHA-256. */
const SCRIPT_REV_CACHE_MAX_ENTRIES = 64;
const SCRIPT_REV_CACHE_MAX_CHARS = 1_000_000;
const scriptRevCache = new Map<string, string>();
let scriptRevCacheChars = 0;

/** The workers' own code and settings: a change to them names new workers, so none is loaded with an old copy. */
let harnessRevisionMemo: Promise<string> | null = null;
let harnessRevisionValue: string | null = null;
const harnessRevision = (): Promise<string> | string =>
  harnessRevisionValue ??
  (harnessRevisionMemo ??= sha256Hex(
    [SOLO_HARNESS, sharedHarness([["watch", "w"]], "t"), NOT_RUN_HARNESS, COMPATIBILITY_DATE, CPU_MS, SUBREQUESTS].join("\u0000"),
  ).then((hash) => {
    harnessRevisionValue = hash.slice(0, 8);
    return harnessRevisionValue;
  }));

export type WatchRun =
  | { ok: true; found: string; stateJson: string | null; durationMs: number }
  /** `notRun`: the script never started, so the check can safely be tried again. */
  | { ok: false; error: string; durationMs: number; notRun?: true };

/** The account's saved watch scripts, which share one worker. */
export type WatchBundleSource = {
  /**
   * Every saved watch script with its revision (`watchScriptRevision`), and whether that revision runs in a worker
   * of its own (`isolate`).
   */
  members: () => Promise<Array<{ scheduleId: string; rev: string; alone: boolean }>>;
  /** Saved scripts by watch, to load the worker from. */
  scripts: (scheduleIds: readonly string[]) => Map<string, string>;
  /** A watch's stored revision doesn't match its script (an older writer changed it): work it out again. */
  stale: (scheduleId: string) => void;
  /** This revision of a watch's script broke a shared worker or changed something shared: it runs alone from now. */
  isolate: (scheduleId: string, rev: string) => void;
};

const clip = (value: string, max: number): string =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

/**
 * A script's revision, its hash and its size in UTF-8 bytes: what the shared worker is told apart by, and packed by.
 * Stored beside each saved script.
 */
export const watchScriptRevision = async (script: string): Promise<string> => {
  const cached = scriptRevCache.get(script);
  if (cached !== undefined) return cached;
  const bytes = TEXT_ENCODER.encode(script);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const rev = `${hexPrefix(digest, 16)}-${bytes.byteLength}`;
  if (script.length <= SCRIPT_REV_CACHE_MAX_CHARS) {
    while (
      scriptRevCache.size >= SCRIPT_REV_CACHE_MAX_ENTRIES ||
      (scriptRevCache.size > 0 && scriptRevCacheChars + script.length > SCRIPT_REV_CACHE_MAX_CHARS)
    ) {
      const oldest = scriptRevCache.keys().next().value;
      if (oldest === undefined) break;
      scriptRevCache.delete(oldest);
      scriptRevCacheChars -= oldest.length;
    }
    scriptRevCache.set(script, rev);
    scriptRevCacheChars += script.length;
  }
  return rev;
};

const revisionSize = (rev: string): number => Number(rev.slice(rev.lastIndexOf("-") + 1)) || 0;

type Member = { scheduleId: string; rev: string; alone: boolean };
type Layout = {
  /** Each shared worker's watches, by id, together under `BUNDLE_MAX_BYTES`. */
  bins: Member[][];
  binOf: Map<string, number>;
  memberOf: Map<string, Member>;
  keys: Map<number, Promise<string>>;
  tokens: Map<string, Promise<string>>;
};

/**
 * How an account's watches split into shared workers: in id order, each worker filled up to `BUNDLE_MAX_BYTES`. Worked
 * out once for each list of members (`WatchBundleSource.members` hands out the same list until one changes).
 */
const layouts = new WeakMap<readonly Member[], Layout>();
const layoutOf = (all: readonly Member[]): Layout => {
  const known = layouts.get(all);
  if (known) return known;
  const memberOf = new Map<string, Member>();
  for (const member of all) memberOf.set(member.scheduleId, member);
  const sorted = all
    .filter((member) => !member.alone)
    .sort((a, b) => (a.scheduleId < b.scheduleId ? -1 : a.scheduleId > b.scheduleId ? 1 : 0));
  const bins: Member[][] = [];
  const binOf = new Map<string, number>();
  let size = 0;
  for (const member of sorted) {
    const bytes = revisionSize(member.rev);
    if (bins.length === 0 || (size + bytes > BUNDLE_MAX_BYTES && size > 0)) {
      bins.push([]);
      size = 0;
    }
    bins[bins.length - 1]!.push(member);
    binOf.set(member.scheduleId, bins.length - 1);
    size += bytes;
  }
  const layout: Layout = { bins, binOf, memberOf, keys: new Map(), tokens: new Map() };
  layouts.set(all, layout);
  return layout;
};

type Invoked =
  | { lost: false; body: { ok?: unknown; found?: unknown; state?: unknown; error?: unknown; notRun?: unknown; hardened?: unknown } }
  | { lost: false; timedOut: true }
  | { lost: true; error: string };

const invoke = async (worker: WorkerStub, body: Record<string, unknown>, token = ""): Promise<Invoked> => {
  try {
    const response = await worker
      .getEntrypoint(undefined, { limits: { cpuMs: CPU_MS, subRequests: SUBREQUESTS } })
      .fetch("https://watch.stella.internal/check", {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { "x-watch-token": token } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      });
    const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") {
      return { lost: true, error: `The check answered ${response.status} without a result.` };
    }
    return { lost: false, body: parsed };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") return { lost: false, timedOut: true };
    return { lost: true, error: error instanceof Error ? error.message : String(error) };
  }
};

/** A secret only this backend knows, so module names and tokens can't be worked out from inside a worker. */
const secretName = async (env: Cloudflare.Env, ...parts: string[]): Promise<string> =>
  (await sha256Hex([env.CAPABILITY_SIGNING_KEY, "watch-worker", ...parts].join("\u0000"))).slice(0, 32);

const sharedWorker = async (
  env: Cloudflare.Env,
  ownerId: string,
  scheduleId: string,
  rev: string,
  source: WatchBundleSource,
  /** The script is being tried before it is saved, so it differs from the saved one on purpose. */
  saving: boolean,
): Promise<{ worker: WorkerStub; token: string } | null> => {
  const all = await source.members();
  const layout = layoutOf(all);
  const self = layout.memberOf.get(scheduleId);
  if (!self || self.rev !== rev) {
    // Its saved script has another revision than the one stored for it (an older writer saved it): store it again.
    if (self && !saving) source.stale(scheduleId);
    return null;
  }
  if (self.alone) return null;
  const bin = layout.binOf.get(scheduleId);
  if (bin === undefined) return null;
  const mine = layout.bins[bin]!;
  let keyed = layout.keys.get(bin);
  if (!keyed) {
    keyed = sha256Hex(mine.map((member) => `${member.scheduleId}:${member.rev}`).join("\n")).then((hash) => hash.slice(0, 24));
    layout.keys.set(bin, keyed);
  }
  const key = await keyed;
  const id = `watches:${ownerId}:${await harnessRevision()}:${key}`;
  const tokenKey = `${id}\u0000${env.CAPABILITY_SIGNING_KEY ?? ""}`;
  let tokenPromise = layout.tokens.get(tokenKey);
  if (!tokenPromise) {
    tokenPromise = secretName(env, id, "token");
    layout.tokens.set(tokenKey, tokenPromise);
  }
  const token = await tokenPromise;
  const worker = env.LOADER.get(id, async () => {
    const scripts = source.scripts(mine.map((member) => member.scheduleId));
    const names: Array<[string, string]> = [];
    const modules: Record<string, string> = {};
    // The worker's id names these exact scripts: one changed since can't be loaded under it. Every such
    // revision is worked out again, so the next check names the worker right.
    let changed = false;
    for (const member of mine) {
      const script = scripts.get(member.scheduleId);
      if (script === undefined || (await watchScriptRevision(script)) !== member.rev) {
        if (script !== undefined) source.stale(member.scheduleId);
        changed = true;
        continue;
      }
      const name = await secretName(env, id, member.scheduleId);
      names.push([member.scheduleId, name]);
      modules[`w/${name}.js`] = script;
    }
    // Throwing here would look like a check that broke its worker: this one answers that nothing ran.
    if (changed) {
      return {
        compatibilityDate: COMPATIBILITY_DATE,
        mainModule: "bundle.js",
        modules: { "bundle.js": NOT_RUN_HARNESS },
        limits: { cpuMs: CPU_MS, subRequests: SUBREQUESTS },
      };
    }
    modules["bundle.js"] = sharedHarness(names, token);
    return {
      compatibilityDate: COMPATIBILITY_DATE,
      mainModule: "bundle.js",
      modules,
      limits: { cpuMs: CPU_MS, subRequests: SUBREQUESTS },
    };
  });
  return { worker, token };
};

export const runWatchCheck = async (
  env: Cloudflare.Env,
  /** `event`: what set an event watch off; the script decides whether it is a finding. */
  input: {
    ownerId: string;
    scheduleId: string;
    script: string;
    stateJson: string | null;
    event?: unknown;
    /** Loads the script and checks its shape without calling it. */
    loadOnly?: boolean;
    /** The account's saved watches. Without it, or for a script not saved yet, the check runs alone. */
    bundle?: WatchBundleSource;
    /** A first check of a script about to be saved. */
    saving?: boolean;
  },
): Promise<WatchRun> => {
  const started = Date.now();
  const failed = (error: string): WatchRun => ({
    ok: false,
    error: clip(error, ERROR_MAX_CHARS),
    durationMs: Date.now() - started,
  });
  const finish = (invoked: Invoked): WatchRun => {
    if (invoked.lost) return failed(invoked.error);
    if ("timedOut" in invoked) return failed(`The check took longer than ${RUN_TIMEOUT_MS / 1000}s.`);
    const body = invoked.body;
    if (body.ok !== true) return failed(typeof body.error === "string" ? body.error : "The check failed.");
    const stateJson = body.state === null || body.state === undefined ? null : JSON.stringify(body.state);
    if (stateJson && stateJson.length > WATCH_STATE_MAX_BYTES) {
      return failed(`The check's state is larger than ${WATCH_STATE_MAX_BYTES} bytes; keep only what the next check compares against.`);
    }
    const found = typeof body.found === "string" ? clip(body.found.trim(), FOUND_MAX_CHARS) : "";
    return { ok: true, found, stateJson, durationMs: Date.now() - started };
  };
  try {
    let state: unknown = null;
    if (input.stateJson) {
      try {
        state = JSON.parse(input.stateJson);
      } catch {
        state = null;
      }
    }
    const body = {
      id: input.scheduleId,
      state,
      ...(input.event !== undefined ? { event: input.event } : {}),
      ...(input.loadOnly ? { loadOnly: true } : {}),
    };
    const rev = await watchScriptRevision(input.script);
    const shared = input.bundle && !input.loadOnly
      ? await sharedWorker(env, input.ownerId, input.scheduleId, rev, input.bundle, input.saving === true).catch((error: unknown) => {
          console.log(JSON.stringify({
            event: "watch_shared_worker_unavailable",
            scheduleId: input.scheduleId,
            error: clip(error instanceof Error ? error.message : String(error), 300),
          }));
          return null;
        })
      : null;
    if (shared && input.bundle) {
      const invoked = await invoke(shared.worker, body, shared.token);
      // Nothing ran (its worker was loading other scripts than the ones saved): it can safely run alone now.
      const notRun = !invoked.lost && !("timedOut" in invoked) && invoked.body.notRun === true;
      if (!notRun) {
        // The script may have run before its worker broke (and made requests, or taken an event), so the check
        // isn't run again: it fails, and the script runs alone from its next check, away from the others.
        if (invoked.lost || (!("timedOut" in invoked) && invoked.body.hardened === true)) {
          input.bundle.isolate(input.scheduleId, rev);
          console.log(JSON.stringify({
            event: "watch_runs_alone",
            scheduleId: input.scheduleId,
            reason: invoked.lost ? "lost" : "hardened",
            error: clip(invoked.lost ? invoked.error : String(invoked.body.error ?? ""), 300),
          }));
          const run = finish(invoked);
          return run.ok
            ? run
            : failed(`${run.error}\n${invoked.lost
              ? "Its worker stopped during this check; from the next check it runs in a worker of its own."
              : "It tried to change something every watch shares; from the next check it runs in a worker of its own."}`);
        }
        return finish(invoked);
      }
    }
    const alone = env.LOADER.get(`watch-alone:${input.ownerId}:${input.scheduleId}:${await harnessRevision()}:${rev}`, () => ({
      compatibilityDate: COMPATIBILITY_DATE,
      mainModule: "harness.js",
      modules: { "harness.js": SOLO_HARNESS, "check.js": input.script },
      limits: { cpuMs: CPU_MS, subRequests: SUBREQUESTS },
    }));
    return finish(await invoke(alone, body));
  } catch (error) {
    // Everything that can throw here comes before a script is called.
    return { ok: false, error: clip(error instanceof Error ? error.message : String(error), ERROR_MAX_CHARS), durationMs: Date.now() - started, notRun: true };
  }
};
