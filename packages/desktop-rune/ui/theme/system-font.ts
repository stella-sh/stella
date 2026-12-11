import { execFile, spawnSync } from "node:child_process";

const LINUX_STACK = ["Segoe UI", "Roboto", "Helvetica Neue", "Noto Sans", "Arial"];

const PREFETCHED = Symbol.for("stella.rune.systemFontFamily");
type FontGlobal = { [PREFETCHED]?: string };

let resolved: string | null = null;

/** The engine's fontconfig lookup when the host runs inside the engine (INTERFACES.md "T2b capability table"). */
const nativeFamily = (globalThis as { __stellaNative?: { platform?: { systemFontFamily?: (candidates: string[]) => string | null } } }).__stellaNative?.platform?.systemFontFamily;

const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8", env: process.env }).stdout ?? "";
const runAsync = (cmd: string, args: string[]) =>
  new Promise<string>((resolve) => execFile(cmd, args, { encoding: "utf8", env: process.env }, (_error, stdout) => resolve(stdout ?? "")));

/** The family fontconfig binds strongly to `family` after config substitution (aliases such as Roboto → Liberation Sans). */
const strongFamilies = (pattern: string): string[] => {
  const line = pattern.split("\n").find((l) => l.trim().startsWith("family:")) ?? "";
  return [...line.matchAll(/"([^"]+)"\(s\)/g)].map((m) => m[1]!);
};

export async function prefetchSystemFontFamily(): Promise<void> {
  if (process.platform !== "linux") return;
  if (nativeFamily) {
    (globalThis as FontGlobal)[PREFETCHED] = nativeFamily(LINUX_STACK) ?? "sans";
    return;
  }
  const answers = await Promise.all(
    LINUX_STACK.map((family) => Promise.all([runAsync("fc-match", [family, "--format=%{family[0]}"]), runAsync("fc-pattern", ["-c", family, "family"])])),
  );
  const index = answers.findIndex(([matched, pattern]) => matched.trim() && strongFamilies(pattern).includes(matched.trim()));
  (globalThis as FontGlobal)[PREFETCHED] = index >= 0 ? answers[index]![0].trim() : "sans";
}

export function systemFontFamily(): string {
  if (resolved) return resolved;
  if (process.platform === "darwin") return (resolved = "System Font");
  if (process.platform === "win32") return (resolved = "Segoe UI");
  const prefetched = (globalThis as FontGlobal)[PREFETCHED];
  if (prefetched) return (resolved = prefetched);
  if (nativeFamily) return (resolved = nativeFamily(LINUX_STACK) ?? "sans");
  for (const family of LINUX_STACK) {
    const matched = run("fc-match", [family, "--format=%{family[0]}"]).trim();
    if (matched && strongFamilies(run("fc-pattern", ["-c", family, "family"])).includes(matched)) return (resolved = matched);
  }
  return (resolved = "sans");
}
