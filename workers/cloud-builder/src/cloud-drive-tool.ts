import type { TSchema } from "@sinclair/typebox";
import {
  DRIVE_TOOL_DESCRIPTION,
  DRIVE_TOOL_NAME,
  DRIVE_TOOL_PARAMETERS,
  DRIVE_TOOL_REPLAY,
} from "@stella/runtime/kernel/tools/defs/drive-def.js";
import { runDriveList, type DriveListPage } from "@stella/runtime/kernel/tools/defs/drive-list-action.js";
import {
  DRIVE_TRASH_ACTIONS,
  runDriveTrashAction,
  type DriveTrashActions,
} from "@stella/runtime/kernel/tools/defs/drive-trash-actions.js";
import type { CloudCodeSourceAgentTool } from "./cloud-code-tool.js";
import { WORLD_ROOT } from "./workspace.js";


const failure = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  details: null,
  isError: true,
});

export type CloudDriveToolOptions = Readonly<{
  ownerInternal: (name: string, args: unknown) => Promise<unknown>;
}>;

export const createCloudDriveTool = (
  options: CloudDriveToolOptions,
): CloudCodeSourceAgentTool => ({
  name: DRIVE_TOOL_NAME,
  replay: DRIVE_TOOL_REPLAY,
  label: "Drive",
  workingText: "Working in the drive",
  description: DRIVE_TOOL_DESCRIPTION,
  parameters: DRIVE_TOOL_PARAMETERS as unknown as TSchema,
  execute: async (_toolCallId, params) => {
    const args = (params ?? {}) as Record<string, unknown>;
    const action = typeof args.action === "string" ? args.action.trim() : "";
    const trashAction = DRIVE_TRASH_ACTIONS.find((name) => name === action);
    if (action !== "list" && action !== "fetch" && !trashAction) {
      return failure("drive requires action to be 'list', 'fetch', 'delete', 'deleted' or 'restore'.");
    }
    try {
      if (trashAction) {
        const outcome = await runDriveTrashAction(trashAction, args, {
          moveToTrash: async (paths) =>
            (await options.ownerInternal("drive.moveToTrash", { paths })) as Awaited<ReturnType<DriveTrashActions["moveToTrash"]>>,
          trash: async (limit) =>
            (await options.ownerInternal("drive.trash", { limit })) as Awaited<ReturnType<DriveTrashActions["trash"]>>,
          restore: async (ids) =>
            (await options.ownerInternal("drive.restore", { ids })) as Awaited<ReturnType<DriveTrashActions["restore"]>>,
        });
        return outcome.ok
          ? { content: [{ type: "text" as const, text: outcome.text }], details: outcome.details }
          : failure(outcome.error);
      }
      if (action === "list") {
        const outcome = await runDriveList(args, async (listArgs) => (await options.ownerInternal("drive.list", listArgs)) as DriveListPage);
        return outcome.ok
          ? { content: [{ type: "text" as const, text: `${outcome.text}${outcome.details.files.length > 0 && !outcome.details.cursor ? "\nUse drive fetch with one of these paths to get a path to Read." : ""}` }], details: outcome.details }
          : failure(outcome.error);
      }

      const drivePath = typeof args.path === "string" ? args.path.trim() : "";
      if (!drivePath) {
        return failure("drive fetch requires the file's drive path.");
      }
      const file = (await options.ownerInternal("drive.fileUrl", {
        path: drivePath,
      })) as { path: string; name: string; sizeBytes: number; contentType: string };
      const worldPath = `${WORLD_ROOT}/drive/${file.path}`;
      return {
        content: [
          {
            type: "text" as const,
            text: `${file.path} is available at ${worldPath} (${file.contentType}, ${file.sizeBytes} bytes). Use Read with that absolute path.`,
          },
        ],
        details: {
          drivePath: file.path,
          path: worldPath,
          contentType: file.contentType,
          sizeBytes: file.sizeBytes,
        },
      };
    } catch (error) {
      return failure(
        `The user's drive refused that request: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  },
});
