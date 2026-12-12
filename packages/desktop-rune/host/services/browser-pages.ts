import { readFileSync } from "node:fs";
import path from "node:path";
import { hostRunsInEngine } from "../../../node-shared/shared/engine-native";
import type { ModulesBuild } from "./ui-modules-format";

export const BROWSER_PAGES = {
  "agent-page-guard": "../../main/services/in-app-browser/agent-page-guard.page.ts",
} as const;

export type BrowserPageName = keyof typeof BROWSER_PAGES;

export const browserPageFile = (name: BrowserPageName) => path.resolve(import.meta.dir, BROWSER_PAGES[name]);

const LINKER = path.resolve(import.meta.dir, "../../../hermes-host/boot/linker.js");
const UNIT = "\0unit:";

/**
 * One classic script that links a module graph with packages/hermes-host/boot/linker.js. Factories are inlined, never
 * evaluated from strings: page CSPs without 'unsafe-eval' apply to injected scripts too. The linker runs on a private
 * scope object, so the page sees no globals of ours.
 */
function selfContainedScript(build: ModulesBuild): string {
  const units: string[] = [];
  const unit = (code: string) => `${UNIT}${units.push(code) - 1}`;
  const lean: ModulesBuild = {
    ...build,
    code: Object.fromEntries(Object.entries(build.code).map(([file, code]) => [file, unit(code)])),
    ...(build.helpers?.code ? { helpers: { ...build.helpers, code: unit(build.helpers.code) } } : {}),
    deps: build.deps.code ? { ...build.deps, code: unit(build.deps.code) } : build.deps,
  };
  const linker = readFileSync(LINKER, "utf8").trimEnd();
  const tail = "})(globalThis);";
  if (!linker.endsWith(tail)) throw new Error(`${LINKER} no longer ends with ${tail}`);
  return `(function () {
var units = [
${units.join(",\n")}
];
var scope = { __stellaNative: { core: { loadUnit: function (_key, _url, code) { return units[Number(code.slice(${UNIT.length}))]; } } } };
${linker.slice(0, -tail.length)}})(scope);
scope.__stellaLinker.createLinker({ label: "page", host: function (spec) { throw new Error("Cannot find module '" + spec + "' in a browser page"); } }).load(${JSON.stringify(lean)}).entry();
})();
`;
}

async function buildBrowserPageInEngine(file: string, inputs?: Set<string>): Promise<string> {
  const { buildGraph, hostGraphConfig, transpiler } = await import("./hermes-modules");
  const pipeline = `browser-page:${file}`;
  try {
    const build = await buildGraph(pipeline, { ...hostGraphConfig(file), external: [], hostFiles: undefined, target: "esnext" });
    for (const input of build.inputs) inputs?.add(path.resolve(input));
    return selfContainedScript(build);
  } finally {
    transpiler().dispose(pipeline);
  }
}

export async function buildBrowserPage(file: string, inputs?: Set<string>): Promise<string> {
  if (hostRunsInEngine()) return buildBrowserPageInEngine(file, inputs);
  const result = await Bun.build({ entrypoints: [file], format: "iife", target: "browser", metafile: !!inputs } as Parameters<typeof Bun.build>[0]);
  if (!result.success) throw new Error(result.logs.map(String).join("\n"));
  for (const input of Object.keys((result as { metafile?: { inputs: Record<string, unknown> } }).metafile?.inputs ?? {})) {
    if (!input.includes(":")) inputs?.add(path.resolve(input));
  }
  return await result.outputs[0]!.text();
}

const built = new Map<BrowserPageName, Promise<string>>();

export function browserPage(name: BrowserPageName): Promise<string> {
  let text = built.get(name);
  if (!text) built.set(name, (text = buildBrowserPage(browserPageFile(name))));
  return text;
}
