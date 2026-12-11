import { app } from "../host/platform/index.ts";
import { failBootstrapReady, peekPendingHandover, setMainEntryReady } from "../host/services/main-context.ts";
import { configureDevHarnessProtectedStorage } from "./bootstrap/dev-harness-protected-storage.js";
import { registerRendererScheme } from "./source/renderer-protocol.js";
import { configureBrowserBridgeNamespace } from "./services/stella-browser-bridge-namespace.js";

configureBrowserBridgeNamespace({ isPackaged: app.isPackaged });

registerRendererScheme();
configureDevHarnessProtectedStorage({
  isPackaged: app.isPackaged,
});

const isHotSwap = Boolean(peekPendingHandover());

const main = async () => {
  const { bootstrapMainProcess } = await import("./bootstrap.js");
  bootstrapMainProcess();
};

setMainEntryReady(main().catch(async (error) => {
  console.error(error);
  if (isHotSwap) {
    failBootstrapReady(error);
    return;
  }
  try {
    const { reportStartupFailure } = await import("./launcher-client.js");
    const message = error instanceof Error ? error.message : String(error);
    await reportStartupFailure(message.split("\n")[0] || "Stella hit an error while starting.");
  } catch {}
  app.exit(1);
}));
