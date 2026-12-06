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
  let proc: Subprocess<"pipe", "pipe", "inherit"> | null = null;
  let ready: Promise<void> | null = null;
  let nextId = 0;
  const pending = new Map<number, (reply: Reply) => void>();

  const start = () => {
    const bin = transpilerBinary();
    if (!bin) throw new Error("this engine doesn't serve --transpile-server");
    const child = Bun.spawn([bin, "--transpile-server"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    proc = child;
    let resolveReady!: () => void;
    ready = new Promise((resolve) => (resolveReady = resolve));
    void (async () => {
      const decoder = new TextDecoder();
      let parts: string[] = [];
      for await (const chunk of child.stdout) {
        let text = decoder.decode(chunk, { stream: true });
        for (let nl = text.indexOf("\n"); nl >= 0; nl = text.indexOf("\n")) {
          parts.push(text.slice(0, nl));
          text = text.slice(nl + 1);
          const line = parts.join("");
          parts = [];
          if (!line) continue;
          const reply = JSON.parse(line) as Reply;
          if (reply.id === 0) resolveReady();
          else pending.get(reply.id)?.(reply);
          pending.delete(reply.id);
        }
        if (text) parts.push(text);
      }
      if (proc === child) proc = null;
      for (const settle of pending.values()) settle({ id: -1, ok: false, error: "stella-transpile exited" });
      pending.clear();
    })();
  };

  return {
    async build(spec, request) {
      if (!proc) start();
      await ready;
      const id = ++nextId;
      const reply = await new Promise<Reply>((resolve) => {
        pending.set(id, resolve);
        proc!.stdin.write(`${JSON.stringify({ id, config: oxcConfig(spec), modules: request })}\n`);
        proc!.stdin.flush();
      });
      if (!reply.ok) throw new Error(reply.error);
      return reply.modules;
    },
    pid: () => proc?.pid ?? null,
    dispose() {
      proc?.kill();
      proc = null;
    },
  };
}