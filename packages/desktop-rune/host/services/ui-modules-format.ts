export type ImportTag = "m" | "i" | "d" | "r" | "x";
export type ModuleNode = {
  hash: string;
  imports: string[];
};
export type DepsInfo = { hash: string; entries: Record<string, { name: string; cjs: boolean }> };
export type HelpersInfo = { hashes: Record<string, string>; code?: string };
export type ModulesRequest = {
  have: Record<string, string>;
  deps: string | null;
  helpers?: Record<string, string> | null;
  syncToken?: string | null;
  /** Leave out the code of units the engine's bytecode cache holds, compiling the rest there (`js_modules.rs`). */
  omitCached?: boolean;
};
export type ModulesBuild = {
  /** Unit code names app modules under this root relative to it; graph keys are full ids. */
  root?: string;
  packages?: string;
  entry: string;
  graph: Record<string, ModuleNode>;
  delta?: boolean;
  edgesChanged?: boolean;
  removed?: string[];
  syncToken?: string;
  code: Record<string, string>;
  names: Record<string, string[]>;
  exports?: Record<string, string[]>;
  /** Modules whose top level only defines bindings, so evaluating them can wait for a read of an export. */
  pure?: string[];
  hooks?: Record<string, { all: string; decls: Array<[string, string]> }>;
  helpers?: HelpersInfo;
  deps: DepsInfo & { code?: string; chunks?: Record<string, string> };
  inputs: string[];
};

export type ModulesBootFile = {
  root?: string;
  packages?: string;
  entry: string;
  graph: Record<string, ModuleNode>;
  deps: DepsInfo;
  names: Record<string, string[]>;
  exports?: Record<string, string[]>;
  pure?: string[];
  helpers?: Record<string, string>;
  factories: Record<string, Function>;
  lazy: Record<string, string>;
};
export type ModulesLines = Record<string, { url: string; starts: Record<string, number> }>;
export const MODULES_LINES = "ui-modules.json";
export const DEPS_KEY = "stella:deps";
export const DEPS_CHUNK_PREFIX = "stella:deps/";
export const HELPERS_KEY = "stella:helpers";

export const declaredExports = (source: string): string[] => {
  const at = source.indexOf("__export(exports_");
  if (at < 0) return [];
  const open = source.indexOf("{", at);
  const close = open < 0 ? -1 : source.slice(open).search(/\n\s*\}\);/);
  if (open < 0 || close < 0) return [];
  return [...source.slice(open, open + close).matchAll(/^\s*(?:"([^"]+)"|([\w$]+)): \(\) =>/gm)].map((m) => m[1] ?? m[2]!);
};
