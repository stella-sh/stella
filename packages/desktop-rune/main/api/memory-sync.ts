import type { MemorySyncService } from "../services/memory-sync/memory-sync-service.js";
import { memorySyncStatus } from "./events.js";
import { subscribe } from "./define.js";

export const createMemorySyncApi = (options: { service: MemorySyncService }) => ({
  memorySync: {
    getStatus: () => options.service.getStatus(),
    onStatus: subscribe(memorySyncStatus),
    syncNow: () => options.service.syncNow(),
    agree: () => options.service.agree(),
    eraseLocal: () => options.service.eraseLocal(),
    setHeld: (payload: { held: boolean }) =>
      options.service.setHeld(payload?.held !== false),
  },
});
