// Single source of truth for the immutable Kernel boundary in Desktop Rune.
// Used BOTH by the reloadable host+main bundler (to leave Kernel modules external so Gen N+1 binds
// directly to live Kernel singletons) AND by update-plan.ts (to decide which file changes truly
// require a process restart).

import path from "node:path";

/** Normalized paths relative to `packages/desktop-rune/` that live in the immutable Kernel. */
export const KERNEL_MODULE_REL_PATHS = [
  // Kernel infrastructure
  "host/kernel/bridge-io.ts",
  "host/kernel/host-scope.ts",
  "host/kernel/handover.ts",
  "host/kernel/kernel-files.ts",
  "host/kernel/platform-vault.ts",
  "host/kernel/kernel-registry.ts",
  "host/kernel/host-swapper.ts",
  "host/kernel/checkout-move.ts",
  "host/kernel/index.ts",

  // Process entry & React reconciler / DOM shell
  "host/main.tsx",
  "host/app.tsx",
  "host/reconciler.ts",
  "host/store.ts",
  "host/dom/index.ts",
  "host/dom/document.ts",
  "host/dom/media.ts",
  "host/dom/media-element.ts",
  "host/dom/storage.ts",
  "host/dom/intl.ts",
  "host/dom/websocket.ts",

  // Kernel-owned host services (boot, UI loader/registry/scope, stamps, memory trim)
  "host/services/stdio.ts",
  "host/services/bun-guard.ts",
  "host/services/boot-trace.ts",
  "host/services/ui-mode.ts",
  "host/services/source-stamps.ts",
  "host/services/memory-trim.ts",
  "host/services/host-modules.ts",
  "host/services/ui-scope.ts",
  "host/services/ui-loader.ts",
  "host/services/ui-registry.ts",
  "host/services/ui-cache.ts",
  "host/services/ui-ready.ts",
  "host/services/ui-modules-format.ts",
  "host/services/app-ui-spec.ts",
  "host/services/launch-frame.ts",
  "host/services/renderer-errors.ts",
  "host/services/trace.ts",
  "host/services/drawn-menus.ts",
  "host/services/update-transition-scene.ts",
  "host/services/host-bundle.ts",

  // Core platform anchors owning process-lifetime OS handles, windows, sessions & Chromium
  "host/platform/engine.ts",
  "host/platform/ui-events.ts",
  "host/platform/clone.ts",
  "host/platform/app.ts",
  "host/platform/process-singleton.ts",
  "host/platform/v8-value.ts",
  "host/platform/fd-socket.ts",
  "host/platform/screen.ts",
  "host/platform/browser-window.ts",
  "host/platform/web-contents.ts",
  "host/platform/session.ts",
  "host/platform/chromium.ts",
  "host/platform/chromium-page.ts",
  "host/platform/chromium-profiles.ts",
  "host/platform/chrome-runtime.ts",
  "host/platform/zip.ts",
  "host/platform/native-image.ts",
  "host/platform/encoded-image-size.ts",
] as const;

const KERNEL_REL_SET = new Set<string>(KERNEL_MODULE_REL_PATHS);

/** Packages pinned in the immutable Kernel (shared with React reconciler); changing them requires a real restart. */
export const KERNEL_PINNED_PACKAGES = new Set<string>([
  "react",
  "react-dom",
  "react-reconciler",
  "scheduler",
]);

/** Explicit escape hatch marker a file/diff can carry when it reshapes in-memory state incompatibly. */
export const REQUIRES_RESTART_MARKER = "@stella-requires-restart";

const RUNE_PREFIX = "packages/desktop-rune/";

/** Normalize any repo-relative path to forward slashes. */
export const normalizeRepoPath = (relPath: string): string => relPath.replaceAll("\\", "/").replace(/^\.\//, "");

/** Whether a repo-relative path belongs to the immutable Kernel (requires a real restart to apply). */
export function isKernelSourcePath(repoRelPath: string): boolean {
  const norm = normalizeRepoPath(repoRelPath);
  if (norm.startsWith(`${RUNE_PREFIX}host/kernel/`)) return true;
  if (norm.startsWith(`${RUNE_PREFIX}host/dom/`)) return true;
  if (norm.startsWith(`${RUNE_PREFIX}engine/`)) return true;
  if (norm === "packages/desktop/launcher.json" || norm === "launcher.json") return true;
  if (norm === "scripts/lib/module-paths.mjs") return true;
  if (norm.startsWith(RUNE_PREFIX)) {
    const inside = norm.slice(RUNE_PREFIX.length);
    if (KERNEL_REL_SET.has(inside)) return true;
  }
  return false;
}

/** Whether a file inside `packages/desktop-rune/` is a child-process build script (auto-reloaded on next child spawn, no restart needed). */
export function isChildBuildScriptPath(repoRelPath: string): boolean {
  const norm = normalizeRepoPath(repoRelPath);
  return (
    norm === `${RUNE_PREFIX}host/services/ui-build-child.ts` ||
    norm === `${RUNE_PREFIX}host/services/ui-modules-build.ts` ||
    norm === `${RUNE_PREFIX}host/services/host-swap-child.ts` ||
    norm === `${RUNE_PREFIX}host/services/host-bundle-build.ts` ||
    norm === `${RUNE_PREFIX}host/services/host-bundle-plugin.ts` ||
    norm === `${RUNE_PREFIX}host/services/workspace-packages.ts` ||
    norm === `${RUNE_PREFIX}host/vite-compat.ts`
  );
}

/** Given an absolute file path inside `repoRoot`, returns its canonical Kernel module ID (`@stella-kernel/<rel>`) if it is a Kernel module, else null. */
export function kernelModuleIdForAbsolute(absFile: string, repoRoot: string): string | null {
  const rel = normalizeRepoPath(path.relative(repoRoot, absFile));
  if (!rel.startsWith(RUNE_PREFIX)) return null;
  const inside = rel.slice(RUNE_PREFIX.length);
  if (inside.startsWith("host/kernel/") || inside.startsWith("host/dom/") || KERNEL_REL_SET.has(inside)) {
    // Strip extension so imports with or without `.ts`/`.tsx` resolve to the exact same key.
    return `@stella-kernel/${inside.replace(/\.(tsx?|mjs|cjs|js)$/, "")}`;
  }
  return null;
}

/** Whether a repo-relative path lives in the reloadable host+main generation (can hot-swap without restart). */
export function isReloadableHostMainPath(repoRelPath: string): boolean {
  const norm = normalizeRepoPath(repoRelPath);
  if (isKernelSourcePath(norm) || isChildBuildScriptPath(norm)) return false;
  if (norm.startsWith(`${RUNE_PREFIX}main/`)) return true;
  if (norm.startsWith(`${RUNE_PREFIX}host/`)) return true;
  if (norm.startsWith("packages/contracts/")) return true;
  if (norm.startsWith("packages/node-shared/")) return true;
  if (norm.startsWith("packages/owner-store/")) return true;
  if (norm.startsWith("packages/views/")) return true;
  if (norm.startsWith("packages/runtime/host/")) return true;
  return false;
}
