import { execFileSync } from "node:child_process";
import { loadRendererEnv, pairedAppsHosts, type RendererEnv } from "@stella/node-shared/renderer/env.js";

const sourceCommit = (cwd: string): string => {
  try {
    const commit = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
      windowsHide: true,
    }).trim();
    return /^[0-9a-f]{7,40}$/.test(commit) ? `web+s${commit}` : "";
  } catch {
    return "";
  }
};

export const webBuildEnv = (
  uiRoot: string,
  processEnv: NodeJS.ProcessEnv = process.env,
): RendererEnv => {
  const base = loadRendererEnv(uiRoot, "production");
  const pick = (name: string): string =>
    processEnv[`VITE_${name}`] ||
    processEnv[`NEXT_PUBLIC_${name}`] ||
    (typeof base[`VITE_${name}`] === "string" ? (base[`VITE_${name}`] as string) : "");
  const backendUrl = pick("STELLA_BACKEND_URL").trim().replace(/\/+$/, "");
  const paired = pairedAppsHosts(backendUrl);
  const appsHost =
    processEnv.VITE_STELLA_APPS_HOST ||
    processEnv.NEXT_PUBLIC_STELLA_APPS_HOST ||
    paired?.appsHost ||
    pick("STELLA_APPS_HOST");
  if (!backendUrl || !appsHost) {
    throw new Error("Configure the Stella backend and Apps host origins.");
  }
  const webUrl = (pick("STELLA_WEB_URL") || processEnv.NEXT_PUBLIC_STELLA_SITE_URL || "").trim();
  const webVersion = pick("STELLA_WEB_VERSION") || sourceCommit(uiRoot);
  return {
    ...base,
    ...(webUrl ? { VITE_STELLA_WEB_URL: webUrl } : {}),
    ...(webVersion ? { VITE_STELLA_WEB_VERSION: webVersion } : {}),
    VITE_STELLA_WEB_BUILD: "1",
    VITE_STELLA_BACKEND_URL: backendUrl,
    VITE_STELLA_AUTH_URL: pick("STELLA_AUTH_URL").trim().replace(/\/+$/, ""),
    VITE_TURNSTILE_SITE_KEY: pick("TURNSTILE_SITE_KEY"),
    VITE_STELLA_APPS_HOST: appsHost,
    VITE_STELLA_APPS_AUTH_HOST: paired?.appsAuthHost || pick("STELLA_APPS_AUTH_HOST"),
    BASE_URL: "./",
  };
};
