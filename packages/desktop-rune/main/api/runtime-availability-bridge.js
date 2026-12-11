import { webContents } from "../../host/platform/index.ts";
import { preferencesModelsUpdated, runtimeAvailability } from "./events.js";
export const registerRuntimeAvailabilityBridge = ({ getStellaHostRunner, onStellaHostRunnerChanged, }) => {
    let unsubscribeFromRunner = null;
    let unsubscribeFromModelCatalog = null;
    let lastSnapshotKey = null;
    const broadcast = (snapshot) => {
        const snapshotKey = JSON.stringify(snapshot);
        if (lastSnapshotKey === snapshotKey) {
            return;
        }
        lastSnapshotKey = snapshotKey;
        for (const wc of webContents.getAllWebContents()) {
            if (wc.isDestroyed())
                continue;
            runtimeAvailability.send(wc, snapshot);
        }
    };
    const attach = (runner) => {
        unsubscribeFromRunner?.();
        unsubscribeFromRunner = null;
        unsubscribeFromModelCatalog?.();
        unsubscribeFromModelCatalog = null;
        if (!runner)
            return;
        broadcast(runner.getAvailabilitySnapshot());
        unsubscribeFromRunner = runner.onAvailabilityChange((snapshot) => {
            broadcast(snapshot);
        });
        unsubscribeFromModelCatalog = runner.onModelCatalogUpdated((snapshot) => {
            for (const wc of webContents.getAllWebContents()) {
                if (wc.isDestroyed())
                    continue;
                preferencesModelsUpdated.send(wc, snapshot);
            }
        });
    };
    attach(getStellaHostRunner());
    const unsubscribeFromLifecycle = onStellaHostRunnerChanged((runner) => {
        attach(runner);
    });
    return () => {
        unsubscribeFromRunner?.();
        unsubscribeFromRunner = null;
        unsubscribeFromModelCatalog?.();
        unsubscribeFromModelCatalog = null;
        unsubscribeFromLifecycle();
    };
};
