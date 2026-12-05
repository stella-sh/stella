import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const ENTRIES = {
  "packages/node-shared/integrations/cli-install-lock.ts": {
    why: "the launcher's install-agent-clis.mjs loads it while the first `bun install` is still running",
    allow: [],
  },
  "packages/node-shared/shared/os-crypt-secret-service.ts": {
    why: "os-crypt.ts runs it with Bun before the app's packages are installed",
    allow: [],
  },
  "packages/executor-cloud/src/code-wake-protocol.ts": {
    why: "workers/cloud-builder bundles it, so it may reach only shared contracts",
    allow: [/^@stella\/contracts(?:\/|$)/u],
  },
};

const SPECIFIERS = [
  /^\s*import\s+(?!type\b)[^;]*?\bfrom\s*["']([^"']+)["']/gm,
  /^\s*export\s+(?!type\b)[^;]*?\bfrom\s*["']([^"']+)["']/gm,
  /^\s*import\s*["']([^"']+)["']/gm,
  /\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g,
];

const resolveRelative = (root, from, specifier) => {
  const base = path.resolve(path.dirname(path.join(root, from)), specifier);
  const candidates = [base.replace(/\.js$/u, ".ts"), base, `${base}.ts`, path.join(base, "index.ts")];
  const found = candidates.find((candidate) => /\.(?:ts|js|mjs)$/u.test(candidate) && existsSync(candidate));
  return found ? path.relative(root, found) : null;
};

export async function check(root) {
  const problems = [];
  for (const [entry, { why, allow }] of Object.entries(ENTRIES)) {
    const seen = new Set();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.shift();
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(path.join(root, file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//gu, " ")
        .replace(/^\s*\/\/.*$/gmu, "");
      for (const pattern of SPECIFIERS) {
        for (const match of source.matchAll(pattern)) {
          const specifier = match[1];
          if (specifier.startsWith("node:") || allow.some((pattern) => pattern.test(specifier))) continue;
          const local = specifier.startsWith(".") ? resolveRelative(root, file, specifier) : null;
          if (local) {
            queue.push(local);
            continue;
          }
          problems.push(`${file}: imports "${specifier}"; ${entry} may load only node: builtins, its own relative files and what its entry allows, because ${why}`);
        }
      }
    }
  }
  return problems;
}