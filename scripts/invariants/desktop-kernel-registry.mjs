import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const RUNE = "packages/desktop-rune";
const FILES = `${RUNE}/host/kernel/kernel-files.ts`;
const REGISTRY = `${RUNE}/host/kernel/kernel-registry.ts`;

const listed = (source, name) => {
  const body = source.match(new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const;`))?.[1];
  return body ? [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]) : null;
};

export async function check(root) {
  const files = readFileSync(path.join(root, FILES), "utf8");
  const kernel = listed(files, "KERNEL_MODULE_REL_PATHS");
  const kernelOnly = listed(files, "KERNEL_PRIVATE_REL_PATHS");
  if (!kernel || !kernelOnly) return [`${FILES}: KERNEL_MODULE_REL_PATHS and KERNEL_PRIVATE_REL_PATHS must be \`[...] as const\` string lists`];
  const registered = new Set([...readFileSync(path.join(root, REGISTRY), "utf8").matchAll(/^  "@stella-kernel\/([^"]+)":/gm)].map((m) => m[1]));
  const inFolders = ["host/kernel", "host/dom"].flatMap((dir) =>
    readdirSync(path.join(root, RUNE, dir)).filter((name) => /\.tsx?$/.test(name)).map((name) => `${dir}/${name}`),
  );
  const problems = [];
  for (const rel of new Set([...kernel, ...inFolders])) {
    if (kernelOnly.includes(rel)) continue;
    if (!registered.has(rel.replace(/\.tsx?$/, ""))) {
      problems.push(`${RUNE}/${rel} is a Kernel module that reloadable host code can import, but ${REGISTRY} doesn't register it (register it, or list it in KERNEL_PRIVATE_REL_PATHS)`);
    }
  }
  for (const rel of kernelOnly) {
    if (!kernel.includes(rel)) problems.push(`${FILES}: KERNEL_PRIVATE_REL_PATHS lists ${rel}, which isn't in KERNEL_MODULE_REL_PATHS`);
  }
  return problems;
}
