import { APP_ICON_RULES } from "@stella/contracts/app-icon";
import { managePins } from "@stella/node-shared/preferences/dock-pins";
import type { ExtensionFactory } from "../../kernel/extensions/types";

const dock: ExtensionFactory = (pi, services) => {
  pi.registerTool({
    name: "dock",
    agentTypes: ["orchestrator", "general"],
    demoted: { searchTerms: ["pin", "launcher", "game", "app", "shortcut"] },
    description:
      "List, pin or remove desktop dock launchers. Pin replaces by id: send the full record. Supply title and a local executable path (no shell), an HTTP(S) URL, or both. Only the web bookmark syncs; run on each computer needing a native binding. Removing deletes the shared bookmark and this computer’s binding. Never put secrets here. For Stella Apps use view kind app.",
    parameters: {
      type: "object",
      required: ["action"],
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["list", "pin", "remove"] },
        id: { type: "string", description: "Stable lowercase slug. Required except for list." },
        title: { type: "string" },
        icon: { type: "string", description: APP_ICON_RULES },
        command: {
          type: "string",
          description: "Absolute path to an executable, executable script or macOS .app on this computer.",
        },
        args: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        deviceId: { type: "string", description: "Optionally bind command to this Stella device ID." },
        url: { type: "string", description: "Web app or fallback URL, shared through Drive." },
      },
    },
    async execute(input, context) {
      if (context.executionHost !== "device") return { error: "Use dock on a desktop computer." };
      try {
        return { result: await managePins(services.stellaDataDir, context.deviceId, input) };
      } catch (error) {
        return { error: String(error) };
      }
    },
  });
};
export default dock;
