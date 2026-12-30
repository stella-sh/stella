import { promises as fs } from "node:fs";
import path from "node:path";
import { canRetainHost, cancelRetainedHost, checkRetainedHostWindow, commitRetainedHost, stageRetainedHost } from "../../../host/services/retained-host.ts";
import { isLauncherPresent, prepareLauncherHostReplacement, reportLauncherLiveUpdate } from "../../launcher-client.js";
import { ActivationFailed } from "./live-activation.js";
import type { ChangeSetClassification } from "./update-plan.js";

export class HostHandoff {
  private readonly cold = new Set<string>();

  allows(to: string, cls: ChangeSetClassification) {
    return cls.mode === "restart" && cls.retainable === true && !this.cold.has(to) && canRetainHost() &&
      (!isLauncherPresent() || process.env.STELLA_SUPERVISOR_LIVE === "1");
  }

  /** The same window fence used at stage and commit, before spending work on the handoff. */
  async preflight() {
    try {
      await checkRetainedHostWindow();
    } catch (error) {
      throw new ActivationFailed("busy", error instanceof Error ? error.message : String(error));
    }
  }

  async replace(options: {
    to: string;
    target: string;
    select: (stageHost: boolean) => Promise<string>;
    restore: () => Promise<string | null>;
    check: () => Promise<void>;
    log: (event: string, data: Record<string, unknown>) => void;
  }) {
    const { to, target, select, restore, check, log } = options;
    await check();
    let selected = false;
    try {
      const entry = await fs.readFile(path.join(target, "packages/desktop-rune/host/main.tsx"), "utf8");
      if (!entry.includes("STELLA_RETAINED_BOOT_V1")) throw new Error("The new host needs a full start.");
      await stageRetainedHost(target);
      await check();
      selected = true;
      const stageHost = process.env.STELLA_SUPERVISOR_PENDING_HOST === "1" && entry.includes("STELLA_RETAINED_PAINT_V1");
      const commit = await select(stageHost);
      await prepareLauncherHostReplacement(commit, stageHost);
      await check();
      await commitRetainedHost();
    } catch (error) {
      cancelRetainedHost();
      if (selected) {
        const previous = await restore();
        if (previous) await reportLauncherLiveUpdate(previous);
      }
      const reason = error instanceof Error ? error.message : String(error);
      const busy = error instanceof ActivationFailed || /host replacement busy/i.test(reason);
      if (!busy) this.cold.add(to);
      log("app-source.host-handoff-deferred", { to: to.slice(0, 12), reason, busy });
      throw new ActivationFailed("busy", busy ? reason : "The new host needs a full start. Stella will retry when the window can be restarted.");
    }
  }
}