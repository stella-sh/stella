import { existsSync } from "node:fs";
import path from "node:path";
import type { Subprocess } from "bun";
import { envExpression, LAZY_PROSE_CONTRACTS } from "../vite-compat";
import { uiBuildMode } from "./ui-mode";
import { buildGraph, graphTarget, inEngineVm, transpiler } from "./hermes-modules";
import type { ModulesBuild, ModulesRequest } from "./ui-modules-format";
import type { UiBuildSpec } from "./ui-modules-build";

export type OxcConfig = {
  root: string;
  entry: string;
  uiSrc: string;
  external: string[];
  mode: "development" | "production";
  envExpr: string;
  lazyProse: Record<string, string[]>;
  target?: string;
  sourceMaps?: boolean;
  readRoots?: string[];
};

export type OxcModulesBuild = ModulesBuild & { timings?: Record<string, number> };

export const uiTranspiler = (): "bun" | "oxc" => {
  if (inEngineVm()) return "oxc";
  if (process.env.STELLA_UI_TRANSPILER === "bun") return "bun";
  return transpilerBinary() ? "oxc" : "bun";
};

/** The engine executable that started this host, when it serves `--transpile-server`. */
export const transpilerBinary = (): string | null => {
  const features = (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/);
  const exe = process.env.STELLA_RUNE_ENGINE_EXE;
  return exe && features.includes("transpile-server") && existsSync(exe) ? exe : null;
};

export function oxcConfig(spec: UiBuildSpec): OxcConfig {
  const lazyProse: Record<string, string[]> = {};
  for (const [file, options] of Object.entries(LAZY_PROSE_CONTRACTS)) lazyProse[file] = [...(options.eager ?? [])];
  const entry = path.resolve(spec.entry);
  const uiSrc = path.dirname(entry);
  return {
    root: path.resolve(uiSrc, "../../.."),
    entry,
    uiSrc,
    external: spec.external,
    mode: uiBuildMode(),
    envExpr: envExpression(),
    lazyProse,
    target: process.env.STELLA_UI_TRANSPILE_TARGET || undefined,
    ...(spec.readRoots ? { readRoots: spec.readRoots } : {}),
  };
}

type Reply = { id: number; ok: true; modules: OxcModulesBuild } | { id: number; ok: false; error: string };

export type OxcBuilder = {
  build(spec: UiBuildSpec, request: ModulesRequest): Promise<OxcModulesBuild>;
  pid(): number | null;
  dispose(): void;
};

let engineBuilders = 0;

/** The engine's own oxc pipeline, when the host runs inside the engine; one named pipeline per builder (app UI, each draft preview). */
function createEngineOxcBuilder(): OxcBuilder {
  const name = `ui-${++engineBuilders}`;
  return {
    build: (spec, request) => buildGraph(name, { ...oxcConfig(spec), target: graphTarget() }, request) as Promise<OxcModulesBuild>,
    pid: () => null,
    dispose: () => transpiler().dispose(name),
  };
}

/** The oxc transpiler (`engine/transpile`): in the engine when the host runs there, else a long-lived child speaking JSON lines. */
export function createOxcBuilder(): OxcBuilder {
  if (inEngineVm()) return createEngineOxcBuilder();
  type Session = { child: Subprocess<"pipe", "pipe", "inherit">; ready: Promise<void>; pending: Map<number, (reply: Reply) => void>; ended: boolean; end(error: string): void };
  let session: Session | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let nextId = 0;

  const start = (): Session => {
    const bin = transpilerBinary();
    if (!bin) throw new Error("this engine doesn't serve --transpile-server");
    const child = Bun.spawn([bin, "--transpile-server"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    ready.catch(() => {});
    const s: Session = {
      child,
      ready,
      pending: new Map(),
      ended: false,
      end(error) {
        if (s.ended) return;
        s.ended = true;
        if (session === s) session = null;
        clearTimeout(startup);
        rejectReady(new Error(error));
        for (const settle of s.pending.values()) settle({ id: -1, ok: false, error });
        s.pending.clear();
        child.kill();
      },
    };
    const startup = setTimeout(() => s.end(`the UI transpiler didn't start within ${OXC_STARTUP_MS / 1000} s`), OXC_STARTUP_MS);
    void (async () => {
      const decoder = new TextDecoder();
      let partial = "";
      try {
        for await (const chunk of child.stdout) {
          partial += decoder.decode(chunk, { stream: true });
          for (let nl = partial.indexOf("\n"); nl >= 0; nl = partial.indexOf("\n")) {
            const line = partial.slice(0, nl);
            partial = partial.slice(nl + 1);
            if (!line) continue;
            const reply = JSON.parse(line) as Reply;
            if (reply.id === 0) {
              clearTimeout(startup);
              resolveReady();
            } else {
              s.pending.get(reply.id)?.(reply);
              s.pending.delete(reply.id);
            }
          }
        }
        s.end("the UI transpiler exited");
      } catch (error) {
        s.end(`the UI transpiler's reply was unreadable: ${error instanceof Error ? error.message : error}`);
      }
    })();
    return (session = s);
  };

  const retireWhenIdle = (s: Session) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (s.pending.size === 0) s.end("idle");
    }, OXC_IDLE_MS);
    idleTimer.unref();
  };

  return {
    async build(spec, request) {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      const s = session ?? start();
      try {
        await s.ready;
        const id = ++nextId;
        const reply = await new Promise<Reply>((resolve) => {
          const deadline = setTimeout(() => s.end(`the UI transpiler didn't answer within ${OXC_REQUEST_MS / 1000} s`), OXC_REQUEST_MS);
          s.pending.set(id, (r) => { clearTimeout(deadline); resolve(r); });
          try {
            s.child.stdin.write(`${JSON.stringify({ id, config: oxcConfig(spec), modules: request })}\n`);
            s.child.stdin.flush();
          } catch (error) {
            s.end(`the UI transpiler couldn't be written to: ${error instanceof Error ? error.message : error}`);
          }
        });
        if (!reply.ok) throw new Error(reply.error);
        return reply.modules;
      } finally {
        if (!s.ended && s.pending.size === 0) retireWhenIdle(s);
      }
    },
    pid: () => session?.child.pid ?? null,
    dispose() {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      session?.end("disposed");
    },
  };
}
const OXC_STARTUP_MS = 15_000;
const OXC_REQUEST_MS = 120_000;
const OXC_IDLE_MS = 30_000;