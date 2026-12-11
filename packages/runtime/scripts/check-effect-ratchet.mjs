import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isEntryPoint } from "../../../scripts/lib/entry-point.mjs";

const bannedPatterns = [
  { label: "new AbortController", regex: /\bnew\s+AbortController\b/g },
  { label: "setTimeout(", regex: /\bsetTimeout\s*\(/g },
  { label: "setInterval(", regex: /\bsetInterval\s*\(/g },
];

const ignoredDirectories = new Set([
  "node_modules",
  "dist",
  "coverage",
  "release",
  ".image",
  ".wrangler",
  "tests",
  "scripts",
]);
const sourceSuffixes = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
]);
const isTestFile = (name) => /\.test\.[cm]?[jt]sx?$/.test(name);
const isGeneratedFile = (name) => /\.generated\.[cm]?[jt]sx?$/.test(name);

const walk = async (directory) => {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (ignoredDirectories.has(entry.name)) continue;
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(absolutePath)));
    } else if (
      entry.isFile() &&
      sourceSuffixes.has(path.extname(entry.name)) &&
      !isTestFile(entry.name) &&
      !isGeneratedFile(entry.name)
    ) {
      files.push(absolutePath);
    }
  }
  return files;
};

const codeOutsideTemplates = (line, inTemplate) => {
  let code = "";
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (inTemplate) {
      if (char === "\\") index += 1;
      else if (char === "`") inTemplate = false;
      continue;
    }
    if (quote) {
      if (char === "\\") {
        code += char + (line[index + 1] ?? "");
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      code += char;
      continue;
    }
    if (char === "`") {
      inTemplate = true;
      code += " ";
      continue;
    }
    if (char === "/" && line[index + 1] === "/") break;
    if (char === '"' || char === "'") quote = char;
    code += char;
  }
  return { code, inTemplate };
};

const effectBearingTargets = [
  { segments: ["packages", "runtime"], keyPrefix: "" },
  { segments: ["packages", "node-shared"], keyPrefix: "packages/node-shared/" },
  {
    segments: ["packages", "executor-cloud"],
    keyPrefix: "packages/executor-cloud/",
  },
  {
    segments: ["workers", "cloud-builder"],
    keyPrefix: "workers/cloud-builder/",
  },
];

export const scanEffectRatchetTargets = async (repoRoot) => {
  const hitsByFile = new Map();
  for (const target of effectBearingTargets) {
    const targetRoot = path.join(repoRoot, ...target.segments);
    for (const file of await walk(targetRoot)) {
      const text = await readFile(file, "utf8");
      const relativeFile = path.relative(targetRoot, file).replace(/\\/g, "/");
      const allowlistKey = `${target.keyPrefix}${relativeFile}`;
      const lines = text.split("\n");
      let entry = null;
      let inTemplate = false;
      for (let index = 0; index < lines.length; index += 1) {
        const trimmed = lines[index].trim();
        if (
          !inTemplate &&
          (trimmed.startsWith("//") ||
            trimmed.startsWith("*") ||
            trimmed.startsWith("/*"))
        ) {
          continue;
        }
        const scanned = codeOutsideTemplates(lines[index], inTemplate);
        inTemplate = scanned.inTemplate;
        for (const pattern of bannedPatterns) {
          const matches = scanned.code.match(pattern.regex);
          if (!matches) continue;
          if (!entry) {
            entry = { total: 0, byPattern: new Map(), lines: [] };
            hitsByFile.set(allowlistKey, entry);
          }
          entry.total += matches.length;
          entry.byPattern.set(
            pattern.label,
            (entry.byPattern.get(pattern.label) ?? 0) + matches.length,
          );
          entry.lines.push({
            line: index + 1,
            label: pattern.label,
            text: lines[index].trim(),
          });
        }
      }
    }
  }
  return hitsByFile;
};

const loadAllowlist = async (allowlistPath) => {
  let raw;
  try {
    raw = await readFile(allowlistPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(raw);
  const patternLabels = new Set(bannedPatterns.map(({ label }) => label));
  const validPinnedCount = (count) => Number.isInteger(count) && count >= 1;
  const validEntry = (entry) => {
    if (validPinnedCount(entry)) return true;
    if (
      typeof entry !== "object" ||
      entry === null ||
      Array.isArray(entry) ||
      Object.keys(entry).length === 0
    ) {
      return false;
    }
    return Object.entries(entry).every(
      ([label, count]) => patternLabels.has(label) && validPinnedCount(count),
    );
  };
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((entry) => !validEntry(entry))
  ) {
    throw new Error(
      `Malformed allowlist at ${allowlistPath}: expected positive file counts or positive per-pattern counts`,
    );
  }
  return parsed;
};

const isPatternPinnedEntry = (entry) =>
  typeof entry === "object" && entry !== null && !Array.isArray(entry);

export const evaluateEffectRatchet = (hitsByFile, allowlist) => {
  const offenders = [];
  for (const [file, entry] of [...hitsByFile.entries()].sort()) {
    const pinned = allowlist[file];
    if (!isPatternPinnedEntry(pinned)) {
      const allowed = typeof pinned === "number" ? pinned : 0;
      if (entry.total > allowed) {
        offenders.push({ file, entry, allowed, patternOverages: [] });
      }
      continue;
    }

    const patternOverages = [];
    for (const [label, actual] of entry.byPattern) {
      const allowed = pinned[label] ?? 0;
      if (actual > allowed) patternOverages.push({ label, actual, allowed });
    }
    if (patternOverages.length > 0) {
      offenders.push({
        file,
        entry,
        allowed: Object.values(pinned).reduce((sum, count) => sum + count, 0),
        patternOverages,
      });
    }
  }

  const shrinkage = [];
  for (const [file, pinned] of Object.entries(allowlist).sort()) {
    const entry = hitsByFile.get(file);
    if (!isPatternPinnedEntry(pinned)) {
      const actual = entry?.total ?? 0;
      if (actual < pinned) shrinkage.push({ file, allowed: pinned, actual });
      continue;
    }
    for (const [label, allowed] of Object.entries(pinned).sort()) {
      const actual = entry?.byPattern.get(label) ?? 0;
      if (actual < allowed) {
        shrinkage.push({ file, label, allowed, actual });
      }
    }
  }
  return { offenders, shrinkage };
};

const formatByPattern = (byPattern) =>
  [...byPattern.entries()]
    .map(([label, count]) => `${label} x${count}`)
    .join(", ");

if (isEntryPoint(import.meta.url)) {
  const update = process.argv.includes("--update");
  const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
  const runtimeRoot = path.join(repoRoot, "packages", "runtime");
  const allowlistPath = path.join(
    runtimeRoot,
    "scripts",
    "effect-ratchet-allowlist.json",
  );
  const allowlistName = path
    .relative(repoRoot, allowlistPath)
    .replace(/\\/g, "/");

  const hitsByFile = await scanEffectRatchetTargets(repoRoot);
  const allowlist = await loadAllowlist(allowlistPath);

  if (allowlist === null && !update) {
    console.error(
      `Effect ratchet allowlist missing (${allowlistName}). Bootstrap it with:\n` +
        "  node packages/runtime/scripts/check-effect-ratchet.mjs --update",
    );
    process.exit(1);
  }

  const { offenders, shrinkage } =
    allowlist === null
      ? { offenders: [], shrinkage: [] }
      : evaluateEffectRatchet(hitsByFile, allowlist);

  if (offenders.length > 0) {
    console.error(
      "Effect ratchet violations (banned promise-land patterns in Effect-bearing packages):",
    );
    for (const { file, entry, allowed, patternOverages } of offenders) {
      console.error(
        `- ${file}: ${entry.total} hits, ${allowed} allowlisted (${formatByPattern(entry.byPattern)})`,
      );
      for (const {
        label,
        actual,
        allowed: patternAllowed,
      } of patternOverages) {
        console.error(
          `    ${label} debt: ${actual} hits, ${patternAllowed} allowlisted`,
        );
      }
      for (const hit of entry.lines) {
        console.error(`    ${file}:${hit.line} [${hit.label}] ${hit.text}`);
      }
    }
    console.error(
      "\nRewrite these with Effect idioms (Effect.timeout / Schedule / fiber interruption)." +
        " The allowlist (packages/runtime/scripts/effect-ratchet-allowlist.json) only" +
        " ratchets down; new or grown entries are never added.",
    );
    process.exit(1);
  }

  if (update) {
    const next = {};
    for (const file of [...hitsByFile.keys()].sort()) {
      const entry = hitsByFile.get(file);
      const pinned = allowlist?.[file];
      next[file] = isPatternPinnedEntry(pinned)
        ? Object.fromEntries([...entry.byPattern.entries()].sort())
        : entry.total;
    }
    await writeFile(allowlistPath, `${JSON.stringify(next, null, 2)}\n`);
    const dropped = shrinkage.filter((item) => item.actual === 0).length;
    const lowered = shrinkage.length - dropped;
    console.log(
      `Effect ratchet allowlist ${allowlist === null ? "created" : "updated"}: ` +
        `${Object.keys(next).length} files pinned` +
        (lowered > 0 ? `, ${lowered} lowered` : "") +
        (dropped > 0 ? `, ${dropped} removed` : "") +
        ` (${allowlistName})`,
    );
  } else if (shrinkage.length > 0) {
    console.log(
      "Effect ratchet: shrinkage available — ratchet the allowlist down:",
    );
    for (const { file, label, allowed, actual } of shrinkage) {
      console.log(
        actual === 0
          ? `- ${file}${label ? ` [${label}]` : ""}: clean (was ${allowed}) — remove the entry`
          : `- ${file}${label ? ` [${label}]` : ""}: ${actual} actual < ${allowed} allowlisted`,
      );
    }
    console.log(
      "Run: node packages/runtime/scripts/check-effect-ratchet.mjs --update",
    );
  }

  const totalsByPattern = new Map(
    bannedPatterns.map((pattern) => [pattern.label, 0]),
  );
  let total = 0;
  for (const entry of hitsByFile.values()) {
    total += entry.total;
    for (const [label, count] of entry.byPattern) {
      totalsByPattern.set(label, (totalsByPattern.get(label) ?? 0) + count);
    }
  }
  console.log(
    `Effect ratchet OK: ${total} allowlisted hits across ${hitsByFile.size} Effect-bearing files ` +
      `(${formatByPattern(totalsByPattern)})`,
  );
}
