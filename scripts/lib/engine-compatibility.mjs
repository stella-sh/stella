// Review list for an app cut that reuses the *live* engine. Compare the app that will
// ship (source) against live (base), but recover the native side from incoming, before
// the cut restored engine/ and p2p/. Never compare either one to a merge base or HEAD.
//
// A hit isn't permission to upgrade, or proof something breaks. Even a feature check
// needs its *absent* branch exercised on the old binary. Hold the change or record that
// path in engine-review.json. This isn't a semantic compatibility proof: review dynamic
// dispatch, changed meanings/defaults of existing fields and runtime-only dependencies
// (e.g. a renderer bug fix) even when no new name crosses the boundary.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const rune = "packages/desktop-rune";

// Include deletions: removing a fallback or an older codec can require a new engine too.
function changes(base, tip, paths, context = 0) {
  const patch = execFileSync("git", ["-c", "core.quotePath=false", "diff", "--no-color", "--no-renames",
    "--no-ext-diff", "--no-textconv", "--diff-algorithm=myers", "--no-indent-heuristic", "--src-prefix=a/",
    "--dst-prefix=b/", `-U${context}`, base, tip, "--", ...paths], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 });
  const files = [];
  for (const section of patch.split(/^diff --git /m).slice(1)) {
    const [header, ...lines] = section.split("\n");
    const file = /^a\/(.*) b\/\1$/.exec(header)?.[1];
    if (!file) throw new Error(`Cannot inspect engine compatibility for ${header}`);
    const start = lines.findIndex((line) => line.startsWith("@@"));
    const code = start < 0 ? [] : lines.slice(start).filter((line) => /^[ +-]/.test(line) && !/^.\s*(?:\/\/|\/\*|\* |$)/.test(line));
    files.push({ file, code });
  }
  return files;
}

// Extract external names, not Rust identifiers or ordinary English words. Read both
// sides of each edited interface in full (a new platform branch often repeats names).
function newNativeNames(base, incoming) {
  const old = new Set(), added = new Set();
  for (const { file, code } of changes(base, incoming, [
    `${rune}/engine/src`, `${rune}/engine/native/src/glue`, `${rune}/engine/jsvm/src/host.rs`, `${rune}/p2p/src`,
  ], 1_000_000)) {
    if (!file.endsWith(".rs")) continue;
    for (const line of code) {
      const names = line.startsWith("+") ? added : old;
      // Dotted commands, dashed feature words and custom schemes, environment
      // variables and launch switches. Several features share one concat! string.
      for (const [, text] of line.matchAll(/"([\w. -]+)"/g)) {
        for (const word of text.split(" ")) if (/^(?:--|STELLA_|[a-zA-Z]\w*[.-]\w)/.test(word)) names.add(word);
      }
      for (const [, name] of line.matchAll(/(?:\.(?:sync|task|async_|method)\(|"t"\s*:\s*|element_event\([^,]+,\s*|serde\(rename\s*=\s*)"(\w+)"/g)) names.add(name);
      // Several early commands are camelCase rather than dotted (scrollState).
      if (file.endsWith("/commands.rs")) {
        for (const [, name] of line.matchAll(/"(\w+)"\s*(?:=>|\|)/g)) names.add(name);
      }
      if (file.endsWith("/props.rs")) {
        for (const match of line.matchAll(/pub (\w+):|"(\w+)" => Kind::/g)) {
          names.add((match[1] ?? match[2]).replace(/_([a-z])/g, (_, c) => c.toUpperCase()));
        }
      }
    }
  }
  return new Set([...added].filter((name) => !old.has(name)));
}

// Contract definitions and emitters. Only these narrowly scoped files need review
// regardless of spelling: an opcode, field order, bytecode format or type can change
// without introducing any string literal shared by the two sides.
function boundary(file) {
  if (/^packages\/desktop-rune\/host\/(?:bridge|kernel\/bridge-io|platform\/engine|reconciler|rune-jsx\/props)\.ts$/.test(file)) return "native messages, events or element protocol";
  if (file === "packages/node-shared/shared/engine-native.ts") return "shared engine native ABI";
  if (/^packages\/(?:hermes-host\/(?:boot\/|src\/(?:native|boot|install)\.ts)|desktop-rune\/host\/(?:hermes-main|services\/hermes-modules)\.ts)/.test(file)) return "embedded host ABI";
  if (/^packages\/desktop-rune\/(?:host\/services\/host-bundle[^/]*\.ts|scripts\/(?:build-boot-bundles\.ts|ci\/mac-engine-app\.sh))$/.test(file)) return "engine packaging or boot bundle format";
}

// Detect use of an unshipped native name away from its definition, for example in
// an agent storage adapter or a UI component, without gating every such edit.
function consumers(file, code, contract, names) {
  const matches = new Set();
  if (!names.size) return [];
  for (const line of code) {
    if (!line.startsWith("+")) continue;
    const direct = contract || file.startsWith("packages/hermes-host/") || /\b(?:__stellaNative|engineNative|engine|cmd|request|onEngineEvent)\b/.test(line);
    const text = line.replaceAll("?.", ".");
    for (const match of text.matchAll(/--[\w-]+|[a-zA-Z_][\w-]*(?:\.[\w-]+)*/g)) {
      // Match both a wire string (window.stacking) and a JS call
      // (stella.engine.window.stacking); pagePress is onPagePress in JSX.
      const token = match[0], pieces = token.split("."), member = pieces.at(-1);
      const event = member.replace(/^on([A-Z])/, (_, c) => c.toLowerCase());
      for (const name of [token, pieces.slice(-2).join("."), member, event]) {
        if (!names.has(name)) continue;
        // Plain names like get or open also occur in ordinary app code. Look
        // for a native context or a JSX element/attribute, not just a word.
        const jsx = file.endsWith("x") && (text[match.index - 1] === "<" || text[match.index + token.length] === "=");
        if (direct || jsx || member !== event || !/^[a-z]+$/.test(name)) matches.add(name);
      }
    }
  }
  return [...matches].sort();
}

const feature = /\b(?:(?:STELLA_)?(?:RUNE_)?ENGINE_(?:FEATURES|VERSION|ABI|PROTOCOL)|nativeHtmlAllowed|engineFeatures|engineVersion|minimumEngineVersion|stellaEngine)\b/;
const native = /\b(?:__stellaNative|engineNative|STELLA_JS_HOST)\b|\bSTELLA_RUNE_(?:HOST|ENGINE|BRIDGE)_(?!FEATURES\b)\w+/;
const directMessage = /\b(?:onEngineEvent|dispatchEngineEvent|onEngine|stella\.command|engine(?:\(\))?\??\.(?:command|request))\s*(?:<[^\n]*>)?\s*\(|\bcommand\s*\(\s*\{\s*cmd\b/;

export function engineCompatibility(base, source, incoming) {
  const names = newNativeNames(base, incoming);
  const files = changes(base, source, [
    ...["host", "main", "ui", "scripts"].map((dir) => `${rune}/${dir}`),
    ...["agent/src", "runtime", "contracts", "views/src", "hermes-host/src", "hermes-host/boot", "node-shared", "desktop/scripts"].map((dir) => `packages/${dir}`),
    "launcher", "scripts/build-app-bundle.mjs", ".github/workflows/build-rune-engine.yml", ".github/workflows/publish-rune-engine.yml",
    ":(exclude,glob)**/vendor/**", ":(exclude,glob)**/locales/**", ":(exclude,glob)**/*.json",
  ]);
  const findings = [];
  for (const { file, code } of files) {
    if (!/\.(?:[mc]?[jt]sx?|rs|cpp|swift|sh|yml)$/.test(file)) continue;
    const reasons = new Set();
    const contract = boundary(file);
    if (contract) reasons.add(contract);
    const changed = code.map((line) => line.slice(1)).join("\n");
    if (/^\.github\/|^scripts\/|^packages\/desktop(?:-rune)?\/scripts\//.test(file)) {
      // Engine build inputs, not unrelated changes to CI (e.g. Android caches).
      if (!contract && /desktop-rune\/engine\/|\bENGINE_FEATURES\b|(?:^|\s)--features\b|\bstella-engine\b/.test(changed)) reasons.add("engine build inputs or artifact layout");
    } else {
      if (feature.test(changed)) reasons.add("engine capability or version check (verify fallback)");
      if (!contract && native.test(changed)) reasons.add("native host ABI or boot contract");
      if (directMessage.test(changed)) reasons.add("direct engine command or event");
      const matches = consumers(file, code, contract, names);
      if (matches.length) reasons.add(`uses incoming native names: ${matches.join(", ")}`);
    }
    if (reasons.size) findings.push({ file, reason: [...reasons].join("; ") });
  }
  return findings.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
}
