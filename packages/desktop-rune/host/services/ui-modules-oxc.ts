import { existsSync } from "node:fs";
import path from "node:path";
import type { Subprocess } from "bun";
import { envExpression, LAZY_PROSE_CONTRACTS, REPO_ROOT, UI_SRC } from "../vite-compat";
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

export const uiTranspiler = (): "bun" | "oxc" => (inEngineVm() || process.env.STELLA_UI_TRANSPILER === "oxc" ? "oxc" : "bun");

const DEFAULT_BIN = path.resolve(import.meta.dir, "../../engine/transpile/target/release/stella-transpile");

export const transpilerBinary = (): string | null => {
  const bin = process.env.STELLA_UI_TRANSPILER_BIN || DEFAULT_BIN;
  return existsSync(bin) ? bin : null;
};

export function oxcConfig(spec: UiBuildSpec): OxcConfig {
  const lazyProse: Record<string, string[]> = {};
  for (const [file, options] of Object.entries(LAZY_PROSE_CONTRACTS)) lazyProse[file] = [...(options.eager ?? [])];
  return {
    root: REPO_ROOT,
    entry: path.resolve(spec.entry),
    uiSrc: UI_SRC,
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

/** The engine's own oxc pipeline, when the host runs inside the engine. */
function createEngineOxcBuilder(): OxcBuilder {
  return {
    build: (spec, request) => buildGraph("ui", { ...oxcConfig(spec), target: graphTarget() }, request) as Promise<OxcModulesBuild>,
    pid: () => null,
    dispose: () => transpiler().dispose("ui"),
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
    if (!bin) throw new Error("stella-transpile isn't built (packages/desktop-rune/engine/transpile)");
    const child = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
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