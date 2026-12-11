// Packages the UI bundle leaves external (app-ui-spec.ts) and takes from the host, so host and UI
// run one copy: React, and zod, whose schemas, classes and `instanceof` checks cross between them.

import { createRequire } from "node:module";
import * as zod from "zod";

export const UI_EXTERNALS = ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "zod"];

/**
 * zod ships an ESM build (what the host imports) and a CommonJS build (what a `require` of it
 * resolves to), two module instances; the UI's externals are `require`s, including those of a
 * bytecode boot bundle loaded with Node's own `require`. So the host's copy goes in the require
 * cache under the file that `require` resolves from `from`.
 */
const HOST_COPIES: Record<string, object> = { zod };
const sharedOrigins = new Set<string>();

/** Replaces a shared host copy (e.g. `zod` after a pure-JS dependency swap) and updates every origin's require cache. */
export function updateHostModule(spec: string, namespace: object): boolean {
  if (HOST_COPIES[spec] === namespace) return false;
  HOST_COPIES[spec] = namespace;
  for (const from of sharedOrigins) shareHostModules(from);
  return true;
}

const asCommonJs = (namespace: object) => {
  const lazy = (namespace as { __stellaLazyZod?: object }).__stellaLazyZod;
  if (lazy) return lazy;
  const exports: Record<string, unknown> = {};
  Object.defineProperty(exports, "__esModule", { value: true });
  for (const name of Object.keys(namespace)) Object.defineProperty(exports, name, { get: () => (namespace as Record<string, unknown>)[name], enumerable: true });
  return exports;
};

export function shareHostModules(from: string): void {
  sharedOrigins.add(from);
  const require = createRequire(from);
  const Module = require("node:module") as new (id: string) => NodeJS.Module;
  for (const [spec, namespace] of Object.entries(HOST_COPIES)) {
    let file: string;
    try {
      file = require.resolve(spec);
    } catch {
      continue;
    }
    if ((require.cache[file] as { stellaHostCopy?: object } | undefined)?.stellaHostCopy === namespace) continue;
    const module = Object.assign(new Module(file), { filename: file, loaded: true, exports: asCommonJs(namespace), stellaHostCopy: namespace });
    require.cache[file] = module;
  }
}
