import { createStellaBrowserBridgeResource } from "../process-resources/browser-bridge-resource.js";
import { broadcastStellaBrowserBridgeStatus, getAllWindows, } from "./context.js";
import { browserExtensionClientsChanged } from "../api/events.js";
import { isDevHarness } from "../app-identity.js";
export const startStellaBrowserBridge = (context) => {
    // Windows uses per-user native-messaging registrations and fixed bridge ports.
    // A harness has a private home, so its owner lock cannot protect the installed bridge.
    if (process.platform === "win32" && isDevHarness()) return;
    if (context.state.stellaBrowserBridgeService) {
        context.state.stellaBrowserBridgeService.start();
        return;
    }
    const service = createStellaBrowserBridgeResource({
        stellaAppDir: context.config.stellaAppDir,
        stellaDataDir: context.state.stellaDataDirPath ?? context.config.stellaDataDirPath,
        processRuntime: context.state.processRuntime,
        onStatus: (status) => {
            broadcastStellaBrowserBridgeStatus(context, status);
        },
        onExtensionLinkChanged: (link) => {
            context.state.inAppBrowserService?.noteExtensionLink(link.connected);
            browserExtensionClientsChanged.broadcast(getAllWindows(context), link.clients);
        },
    });
    context.state.stellaBrowserBridgeService = service;
    service.start();
};
