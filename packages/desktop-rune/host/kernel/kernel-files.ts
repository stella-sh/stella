import path from "node:path";

export const KERNEL_MODULE_REL_PATHS = [
  "host/kernel/bridge-io.ts",
  "host/kernel/host-scope.ts",
  "host/kernel/native-timers.ts",
  "host/kernel/handover.ts",
  "host/kernel/kernel-files.ts",
  "host/kernel/platform-vault.ts",
  "host/kernel/kernel-registry.ts",
  "host/kernel/host-swapper.ts",
  "host/kernel/checkout-move.ts",
  "host/kernel/index.ts",

  "host/main.tsx",
  "host/hermes-main.ts",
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

  "host/services/stdio.ts",
  "host/services/bun-guard.ts",
  "host/services/boot-trace.ts",
  "host/services/ui-mode.ts",
  "host/services/source-stamps.ts",
  "host/services/memory-trim.ts",
  "host/services/host-modules.ts",
  "host/services/ui-scope.ts",
  "host/services/transparent-frames.ts",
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
  "host/services/shared-exe.ts",
  "host/services/hermes-modules.ts",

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

export const KERNEL_PRIVATE_REL_PATHS = [
  "host/kernel/kernel-registry.ts",
  "host/kernel/host-swapper.ts",
  "host/main.tsx",
  "host/hermes-main.ts",
  "host/app.tsx",
  "host/services/stdio.ts",
  "host/services/bun-guard.ts",
] as const;

export const KERNEL_PINNED_PACKAGES = new Set<string>([
  "react",
  "react-dom",
  "react-reconciler",
  "scheduler",
]);

export const REQUIRES_RESTART_MARKER = "@stella-requires-restart";

const RUNE_PREFIX = "packages/desktop-rune/";

export const normalizeRepoPath = (relPath: string): string => relPath.replaceAll("\\", "/").replace(/^\.\//, "");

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

export function kernelModuleIdForAbsolute(absFile: string, repoRoot: string): string | null {
  const rel = normalizeRepoPath(path.relative(repoRoot, absFile));
  if (!rel.startsWith(RUNE_PREFIX)) return null;
  const inside = rel.slice(RUNE_PREFIX.length);
  if (inside.startsWith("host/kernel/") || inside.startsWith("host/dom/") || KERNEL_REL_SET.has(inside)) {
    return kernelModuleId(inside);
  }
  return null;
}

const kernelModuleId = (inside: string) => `@stella-kernel/${inside.replace(/\.(tsx?|mjs|cjs|js)$/, "")}`;
const KERNEL_PRIVATE_IDS = new Set<string>(KERNEL_PRIVATE_REL_PATHS.map(kernelModuleId));

export const isKernelPrivateModuleId = (id: string): boolean => KERNEL_PRIVATE_IDS.has(id);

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
