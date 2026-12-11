// The stella-renderer scheme and the UI's build mode. The UI itself is served by the host's
// hot-swapped ui/ (host/services/renderer-source.ts); WebViews read stella-media and canvas.

import path from "node:path";
import { app, protocol } from "../../host/platform/index.ts";
import { RENDERER_ORIGIN, RENDERER_SCHEME } from "@stella/node-shared/renderer/origin.js";
import { MEDIA_SCHEME_PRIVILEGES } from "./media-protocol.js";
import { CANVAS_SCHEME_PRIVILEGES } from "./canvas-protocol.js";

export { serveRendererSource, type RendererApplyOutcome } from "../../host/services/renderer-source.ts";

/** Must run before `ready`: the scheme behaves like https (ESM, fetch, CSP 'self'). */
export const registerRendererScheme = () => {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: RENDERER_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        codeCache: true,
      },
    },
    MEDIA_SCHEME_PRIVILEGES,
    CANVAS_SCHEME_PRIVILEGES,
  ]);
};

export const isRendererSourceUrl = (url: string) => url.startsWith(`${RENDERER_ORIGIN}/`);

export const rendererCacheDir = () => path.join(app.getPath("userData"), "Renderer Source Cache");

export type RendererBuildMode = "development" | "production";

export const STELLA_RENDERER_MODE_ENV = "STELLA_RENDERER_MODE";

export const resolveRendererBuildMode = (options: {
  isInstalledProduct: boolean;
  env?: NodeJS.ProcessEnv;
}): RendererBuildMode => {
  const requested = (options.env ?? process.env)[STELLA_RENDERER_MODE_ENV]
    ?.trim()
    .toLowerCase();
  if (requested === "development" || requested === "production") return requested;
  return options.isInstalledProduct ? "production" : "development";
};
