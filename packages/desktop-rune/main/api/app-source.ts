import { session } from "../../host/platform/index.ts";
import type { AppSourceActionResult } from "@stella/contracts/desktop/app-source";
import type { AppSourceService } from "../services/app-source/app-source-service.js";
import { fromWindow, subscribe, type Caller } from "./define.js";
import { appSourceState } from "./events.js";

const unavailable: AppSourceActionResult = {
  ok: false,
  error: "Updates are not available here.",
  reason: "unavailable",
};

export const createAppSourceApi = (options: {
  getService: () => AppSourceService | null;
  appPartition: string;
}) => {
  const service = (caller: Caller) =>
    caller.sender.session === session.fromPartition(options.appPartition)
      ? options.getService()
      : null;

  return {
    appSource: {
      getState: () => options.getService()?.getState() ?? null,
      onState: subscribe(appSourceState),
      apply: fromWindow((caller, name: string): AppSourceActionResult | Promise<AppSourceActionResult> =>
        typeof name === "string"
          ? (service(caller)?.applyDraft(name) ?? unavailable)
          : unavailable,
      ),
      undo: fromWindow((caller, sha: string): AppSourceActionResult | Promise<AppSourceActionResult> =>
        typeof sha === "string"
          ? (service(caller)?.undo(sha) ?? unavailable)
          : unavailable,
      ),
      applyAll: fromWindow((caller): AppSourceActionResult | Promise<AppSourceActionResult> =>
        service(caller)?.applyAll() ?? unavailable,
      ),
      applyIdle: fromWindow((caller): AppSourceActionResult | Promise<AppSourceActionResult> =>
        service(caller)?.applyIdle() ?? unavailable,
      ),
      applyUpstream: fromWindow((caller): AppSourceActionResult | Promise<AppSourceActionResult> =>
        service(caller)?.applyUpstream() ?? unavailable,
      ),
      skip: fromWindow((caller, key: string): AppSourceActionResult | Promise<AppSourceActionResult> =>
        typeof key === "string"
          ? (service(caller)?.skip(key) ?? unavailable)
          : unavailable,
      ),
      setAutoUpdate: fromWindow((caller, on: boolean): AppSourceActionResult | Promise<AppSourceActionResult> =>
        typeof on === "boolean"
          ? (service(caller)?.setAutoUpdate(on) ?? unavailable)
          : unavailable,
      ),
    },
  };
};
