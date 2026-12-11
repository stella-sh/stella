import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const LOOKS_DIR = "packages/desktop-rune/ui/looks";

function walkTs(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTs(abs, out);
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) out.push(abs);
  }
}

export async function check(root) {
  const looksAbs = path.join(root, LOOKS_DIR);
  const problems = [];

  const folders = readdirSync(looksAbs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const folderSet = new Set(folders);

  const registrySource = readFileSync(path.join(looksAbs, "registry.ts"), "utf8");
  const registered = [...registrySource.matchAll(/id:\s*"([^"]+)"/g)].map((m) => m[1]);
  const registeredSet = new Set(registered);
  const enLocalePath = path.join(root, "packages/desktop-rune/ui/shared/i18n/locales/en.json");
  const enLocale = existsSync(enLocalePath) ? JSON.parse(readFileSync(enLocalePath, "utf8")) : null;
  const hasKey = (obj, dotted) => {
    if (!obj || typeof obj !== "object") return false;
    if (dotted in obj) return true;
    let cur = obj;
    for (const part of dotted.split(".")) {
      if (!cur || typeof cur !== "object" || !(part in cur)) return false;
      cur = cur[part];
    }
    return typeof cur === "string";
  };
  for (const m of registrySource.matchAll(/nameKey:\s*"([^"]+)"/g)) {
    const key = m[1];
    if (enLocale && !hasKey(enLocale, key)) {
      problems.push(`${LOOKS_DIR}/registry.ts: nameKey "${key}" is missing from packages/desktop-rune/ui/shared/i18n/locales/en.json`);
    }
  }

  for (const id of folders) {
    if (!registeredSet.has(id)) {
      problems.push(`${LOOKS_DIR}/${id}: folder is not registered in ${LOOKS_DIR}/registry.ts`);
    }
    const indexPath = path.join(looksAbs, id, "index.tsx");
    if (!existsSync(indexPath)) {
      problems.push(`${LOOKS_DIR}/${id}: missing index.tsx entrypoint`);
    } else if (!/\bexport\s+default\b/.test(readFileSync(indexPath, "utf8"))) {
      problems.push(`${LOOKS_DIR}/${id}/index.tsx: must default-export a LookDefinition`);
    }

    const files = [];
    walkTs(path.join(looksAbs, id), files);
    for (const abs of files) {
      const src = readFileSync(abs, "utf8");
      const rel = path.relative(root, abs).replaceAll("\\", "/");
      for (const m of src.matchAll(/from\s+["']\.\.\/([^/"']+)(?:\/|["'])/g)) {
        const target = m[1];
        if (target !== id && folderSet.has(target)) {
          problems.push(`${rel}: look "${id}" must not import from sibling look "${target}"`);
        }
      }
    }
  }

  for (const id of registered) {
    if (!folderSet.has(id)) {
      problems.push(`${LOOKS_DIR}/registry.ts: registered look "${id}" has no matching folder`);
    }
  }

  const pillPath = path.join(looksAbs, "TryOnPill.tsx");
  if (!existsSync(pillPath) || !/\bnoLook\b/.test(readFileSync(pillPath, "utf8"))) {
    problems.push(`${LOOKS_DIR}/TryOnPill.tsx: try-on pill must keep noLook so looks cannot restyle it`);
  }

  return problems;
}
