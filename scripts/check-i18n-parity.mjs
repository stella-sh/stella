#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CATALOG_ROOTS = [
  {
    name: "desktop",
    dir: join(repoRoot, "packages/desktop-rune/ui/shared/i18n/locales"),
  },
  {
    name: "mobile (generated)",
    dir: join(repoRoot, "packages/mobile/src/i18n/locales"),
  },
];

const PLURAL_CATEGORIES = new Set([
  "zero",
  "one",
  "two",
  "few",
  "many",
  "other",
]);

const isPluralNode = (value) => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.every(
      ([category, form]) =>
        PLURAL_CATEGORIES.has(category) && typeof form === "string",
    )
  );
};

const leafPaths = (node, prefix = "", out = new Set()) => {
  if (
    typeof node === "string" ||
    Array.isArray(node) ||
    isPluralNode(node) ||
    node === null ||
    typeof node !== "object"
  ) {
    out.add(prefix);
    return out;
  }
  for (const [key, child] of Object.entries(node)) {
    leafPaths(child, prefix ? `${prefix}.${key}` : key, out);
  }
  return out;
};

/**
 * The paths of keys that appear twice in one object. JSON.parse keeps the last silently, so a second
 * block hides the first block's strings at runtime.
 */
const duplicateKeys = (text) => {
  const found = [];
  let at = 0;
  const space = () => {
    while (/\s/.test(text[at] ?? "")) at += 1;
  };
  const string = () => {
    const start = at;
    at += 1;
    while (text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    at += 1;
    return JSON.parse(text.slice(start, at));
  };
  const value = (path) => {
    space();
    if (text[at] === "{") {
      at += 1;
      const seen = new Set();
      space();
      if (text[at] === "}") return void (at += 1);
      for (;;) {
        space();
        const key = string();
        const child = path ? `${path}.${key}` : key;
        if (seen.has(key)) found.push(child);
        seen.add(key);
        space();
        at += 1; // :
        value(child);
        space();
        if (text[at++] === "}") return;
      }
    }
    if (text[at] === "[") {
      at += 1;
      space();
      if (text[at] === "]") return void (at += 1);
      for (let index = 0; ; index += 1) {
        value(`${path}[${index}]`);
        space();
        if (text[at++] === "]") return;
      }
    }
    if (text[at] === '"') return void string();
    while (at < text.length && !/[\s,}\]]/.test(text[at])) at += 1;
  };
  value("");
  return found;
};

const readCatalog = (dir, locale) => {
  const text = readFileSync(join(dir, `${locale}.json`), "utf8");
  const parsed = JSON.parse(text);
  const duplicates = duplicateKeys(text);
  if (duplicates.length) duplicated.push({ file: join(dir, `${locale}.json`), duplicates });
  return parsed;
};

/** Catalogs with a key twice in one object. */
const duplicated = [];

const checkRoot = ({ name, dir }) => {
  const locales = readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort();
  if (!locales.includes("en")) {
    throw new Error(`${name}: no en.json in ${dir}`);
  }

  const english = leafPaths(readCatalog(dir, "en"));
  const report = [];
  for (const locale of locales) {
    if (locale === "en") continue;
    const translated = leafPaths(readCatalog(dir, locale));
    const missing = [...english].filter((path) => !translated.has(path)).sort();
    const extra = [...translated].filter((path) => !english.has(path)).sort();
    if (missing.length || extra.length) report.push({ locale, missing, extra });
  }
  return {
    name,
    dir,
    localeCount: locales.length,
    keyCount: english.size,
    report,
  };
};

// Catalog parity alone misses a key removed from every language while a caller still
// uses it (notably when the phone merges desktop’s catalogs). Check literal calls
// against English; dynamic keys are assembled at runtime and are not inferred here.
const checkCalls = (root, keys) => {
  if (!existsSync(root)) return;
  for (const file of readdirSync(root, { recursive: true })) {
    if (!/\.tsx?$/.test(file) || file.endsWith(".d.ts")) continue;
    const path = join(root, file);
    const source = readFileSync(path, "utf8");
    const calls = /\b(?:t|tr|translateNow|translatePluralNow|translateArrayNow|tPlural|tArray)\(\s*["']([\w-]+(?:\.[\w-]+)+)["']\s*[,)]/g;
    for (const match of source.matchAll(calls)) {
      if (keys.has(match[1])) continue;
      const line = source.slice(0, match.index).split("\n").length;
      console.error(`${relative(repoRoot, path)}:${line}: unknown translation key ${match[1]}`);
      process.exitCode = 1;
    }
  }
};
const keys = leafPaths(readCatalog(CATALOG_ROOTS[0].dir, "en"));
for (const root of ["desktop-rune/ui", "mobile-rune/ui", "mobile-rune/js"]) {
  checkCalls(join(repoRoot, "packages", root), keys);
}

// The phone ships some English-only copy. It can fall back to English, never to a raw key.
if (process.argv.includes("--calls-only")) process.exit(process.exitCode ?? 0);

const results = CATALOG_ROOTS.map(checkRoot);
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(results, null, 2));
} else {
  for (const { name, localeCount, keyCount, report } of results) {
    console.log(
      `\n${name}: ${localeCount} catalogs, ${keyCount} keys in en.json`,
    );
    if (report.length === 0) {
      console.log("  ✓ every catalog matches en.json exactly");
      continue;
    }
    for (const { locale, missing, extra } of report) {
      console.log(
        `  ✗ ${locale}: ${missing.length} missing, ${extra.length} extra`,
      );
      for (const path of missing) console.log(`      - missing ${path}`);
      for (const path of extra) console.log(`      + extra   ${path}`);
    }
  }
}

for (const { file, duplicates } of duplicated) {
  console.log(`\n  ✗ ${file}: a key appears twice in one object (only the last one is used)`);
  for (const path of duplicates) console.log(`      ! duplicate ${path}`);
}

if (results.some((result) => result.report.length > 0) || duplicated.length > 0) process.exitCode = 1;
