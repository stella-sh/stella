import { session } from "../../host/platform/index.ts";
import type { SelfHostService } from "../services/self-host-service.js";
import { fromWindow, subscribe, type Caller } from "./define.js";
import { selfHostPairLink } from "./events.js";
import { t } from "../services/i18n-service.js";

const refused = () => ({ ok: false as const, error: t("selfHost.errors.notAvailableHere") });

export const createSelfHostApi = (options: {
  service: SelfHostService;
  appPartition: string;
}) => {
  const { service } = options;
  const fromApp = (caller: Caller) =>
    caller.sender.session === session.fromPartition(options.appPartition);

  return {
    selfHost: {
      getState: () => service.getState(),
      takePendingLink: fromWindow((caller) =>
        fromApp(caller) ? service.takePendingLink() : null,
      ),
      inspectLink: (text: string) => service.inspectLink(String(text ?? "")),
      connect: fromWindow((caller, text: string) =>
        fromApp(caller) ? service.connect(String(text ?? "")) : refused(),
      ),
      useDefault: fromWindow((caller) =>
        fromApp(caller) ? service.useDefault() : refused(),
      ),
      listServers: fromWindow((caller) =>
        fromApp(caller) ? service.listServers() : [],
      ),
      switchServer: fromWindow((caller, serverId: string) =>
        fromApp(caller)
          ? service.switchServer(String(serverId ?? ""))
          : { ok: false as const, reason: "error" as const, error: refused().error },
      ),
      removeServer: fromWindow((caller, serverId: string) =>
        fromApp(caller) ? service.removeServer(String(serverId ?? "")) : { ok: false },
      ),
      startPairing: fromWindow((caller) =>
        fromApp(caller) ? service.startPairing() : refused(),
      ),
      pairingStatus: fromWindow((caller, pairingId: string) =>
        fromApp(caller) ? service.pairingStatus(String(pairingId ?? "")) : refused(),
      ),
      cancelPairing: fromWindow((caller, pairingId: string) =>
        fromApp(caller) ? service.cancelPairing(String(pairingId ?? "")) : { ok: false },
      ),
      onPairLink: subscribe(selfHostPairLink),
    },
  };
};
