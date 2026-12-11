import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const EXECUTOR = "workers/cloud-builder/src/cloud-code-executor.ts";
const CLOUD_SRC = "workers/cloud-builder/src";
const DEFS = "packages/runtime/kernel/tools/defs";

const sourceFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });

const literalValue = (expression) => {
  const parts = [];
  const literal = /\s*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')\s*(\+|$)/uy;
  let index = 0;
  while (index < expression.length) {
    literal.lastIndex = index;
    const match = literal.exec(expression);
    if (!match) return undefined;
    const quoted = match[1].startsWith("'") ? `"${match[1].slice(1, -1).replaceAll('\\\'', "'").replaceAll('"', '\\"')}"` : match[1];
    parts.push(JSON.parse(quoted));
    index = literal.lastIndex;
    if (match[2] === "") break;
  }
  return index >= expression.trimEnd().length ? parts.join("") : undefined;
};

export async function check(root) {
  const limitSource = readFileSync(path.join(root, EXECUTOR), "utf8");
  const limitMatch = limitSource.match(/CLOUD_CODE_MAX_TOOL_DESCRIPTION_BYTES = (\d+) \* (\d+);/u);
  if (!limitMatch) return [`${EXECUTOR}: CLOUD_CODE_MAX_TOOL_DESCRIPTION_BYTES is no longer \`a * b\``];
  const limit = Number(limitMatch[1]) * Number(limitMatch[2]);

  const used = new Set();
  for (const file of sourceFiles(path.join(root, CLOUD_SRC))) {
    for (const match of readFileSync(file, "utf8").matchAll(/@stella\/runtime\/kernel\/tools\/defs\/([\w-]+-def)\.js/gu)) {
      used.add(match[1]);
    }
  }

  const problems = [];
  for (const name of [...used].sort()) {
    const file = path.join(DEFS, `${name}.ts`);
    const source = readFileSync(path.join(root, file), "utf8");
    for (const match of source.matchAll(/export const (\w*DESCRIPTION)\s*=\s*([\s\S]*?);\n/gu)) {
      const value = literalValue(match[2]);
      if (value === undefined) continue;
      const bytes = Buffer.byteLength(value, "utf8");
      if (bytes > limit) {
        problems.push(`${file}: ${match[1]} is ${bytes} bytes; the cloud refuses tool descriptions over ${limit} (${EXECUTOR})`);
      }
    }
  }
  return problems;
}
