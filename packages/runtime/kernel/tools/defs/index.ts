import type { ShellState } from "../shell.js";
import type {
  ToolContext,
  ToolDefinition,
  ToolHostOptions,
  ToolResult,
  ToolUpdateCallback,
} from "../types.js";

import { applyPatchTool } from "./apply-patch.js";
import { editTool } from "./edit.js";
import { createExecCommandTool } from "./exec-command.js";
import { grepTool } from "./grep.js";
import { createHtmlTool } from "./html.js";
import { cloudSessionViewDataSetter, cloudSessionViewIndexer, cloudSessionViewKindSetter, cloudSessionViewLookup, cloudSessionViewPublisher, createViewTool, hostRendersViews } from "./view.js";
import { createDriveTool } from "./drive.js";
import { createDriveTransferTools } from "./drive-transfer.js";
import { createImageGenTool } from "./image-gen.js";
import { createMapTool } from "./map.js";
import { createMultiToolUseParallelTool } from "./multi-tool-use-parallel.js";
import { createCodeTool } from "./code.js";
import { readTool } from "./read.js";
import { createAskUserTool } from "./ask-user.js";
import {
  createRequestSecureInputTool,
  createUseSecureValueTool,
} from "./secure-input.js";
import { createScheduleManageTools } from "./schedule-manage.js";
import { createEmailTool } from "./email-tool.js";
import { createScriptDraftTool } from "./script-draft.js";
import { createConnectorStatusTool } from "./connector-status.js";
import { connectPlanTool } from "./connect-plan.js";
import { createWebTool } from "./web.js";
import { writeTool } from "./write.js";
import { createWriteStdinTool } from "./write-stdin.js";

import type { NodeReplKernelRegistry } from "../../computer-use/kernel.js";

export type BuildBuiltinToolsContext = ToolHostOptions & {
  stellaDataDir: string;
  shellState: ShellState;
  nodeReplRegistry:
    | NodeReplKernelRegistry
    | (() => Promise<NodeReplKernelRegistry>);
  executeTool: (
    toolName: string,
    args: Record<string, unknown>,
    context: ToolContext,
    signal?: AbortSignal,
    onUpdate?: ToolUpdateCallback,
  ) => Promise<ToolResult>;
};

export const buildBuiltinTools = (
  options: BuildBuiltinToolsContext,
): ToolDefinition[] => {
  const tools: ToolDefinition[] = [];

  tools.push(
    createExecCommandTool(options.shellState, {
      ...(options.requestBrowserExtensionConnect
        ? {
            requestBrowserExtensionConnect:
              options.requestBrowserExtensionConnect,
          }
        : {}),
    }),
  );
  tools.push(
    createWriteStdinTool(options.shellState, {
      ...(options.requestBrowserExtensionConnect
        ? {
            requestBrowserExtensionConnect:
              options.requestBrowserExtensionConnect,
          }
        : {}),
    }),
  );
  tools.push(applyPatchTool);
  tools.push(writeTool);
  tools.push(editTool);
  const getNodeReplRegistry =
    typeof options.nodeReplRegistry === "function"
      ? options.nodeReplRegistry
      : async () => options.nodeReplRegistry as NodeReplKernelRegistry;
  tools.push(
    createCodeTool({
      getRegistry: getNodeReplRegistry,
    }),
  );
  tools.push(
    createImageGenTool({
      getCloudBackendAuth: options.getCloudBackendAuth,
    }),
  );
  tools.push(
    createMultiToolUseParallelTool({
      executeTool: options.executeTool,
    }),
  );
  tools.push(createAskUserTool({ askUser: options.askUser }));
  tools.push(
    createRequestSecureInputTool({
      requestSecureInput: options.requestSecureInput,
      useSecureValue: options.useSecureValue,
    }),
  );
  tools.push(
    createUseSecureValueTool({
      requestSecureInput: options.requestSecureInput,
      useSecureValue: options.useSecureValue,
      ...(options.revealSecureValueForFill
        ? {
            revealSecureValueForFill: options.revealSecureValueForFill,
            fillSecureBrowserField: async (context, target) =>
              (await getNodeReplRegistry()).fillSecureBrowserField(
                context,
                target,
              ),
          }
        : {}),
    }),
  );
  tools.push(createWebTool({ webSearch: options.webSearch }));

  if (hostRendersViews() || options.publishView) {
    const publish =
      options.publishView ??
      (options.getCloudBackendAuth ? cloudSessionViewPublisher(options.getCloudBackendAuth) : undefined);
    const ownerAuth = options.getOwnerBackendAuth ?? options.getCloudBackendAuth;
    const setData =
      options.setViewData ??
      (ownerAuth ? cloudSessionViewDataSetter(ownerAuth) : undefined);
    const lookup =
      options.lookupView ??
      (ownerAuth ? cloudSessionViewLookup(ownerAuth) : undefined);
    tools.push(
      createViewTool({
        stellaDataDir: options.stellaDataDir,
        rendersHere: hostRendersViews(),
        ...(publish ? { publish } : {}),
        ...(setData ? { setData } : {}),
        ...(lookup ? { lookup } : {}),
        ...(options.viewConversationId ? { conversationId: options.viewConversationId } : {}),
        ...(options.shootView ? { shoot: options.shootView } : {}),
        ...(ownerAuth
          ? {
              index: cloudSessionViewIndexer(ownerAuth),
              setKind: cloudSessionViewKindSetter(ownerAuth),
            }
          : {}),
      }),
    );
  } else {
    tools.push(
      createHtmlTool({
        stellaDataDir: options.stellaDataDir,
        ...(options.getCloudBackendAuth
          ? { getCloudBackendAuth: options.getCloudBackendAuth }
          : {}),
      }),
    );
  }
  tools.push(
    createMapTool({
      ...(options.getCloudBackendAuth
        ? { getCloudBackendAuth: options.getCloudBackendAuth }
        : {}),
    }),
  );

  tools.push(
    ...createScheduleManageTools({ scheduleApi: options.scheduleApi }),
  );
  tools.push(
    createEmailTool({
      ...(options.getCloudBackendAuth
        ? { getCloudBackendAuth: options.getCloudBackendAuth }
        : {}),
    }),
  );
  tools.push(
    createScriptDraftTool({
      stellaDataDir: options.stellaDataDir,
      ...(options.getStellaSiteAuth
        ? { getStellaSiteAuth: options.getStellaSiteAuth }
        : {}),
      ...(options.getCloudBackendAuth
        ? { getCloudBackendAuth: options.getCloudBackendAuth }
        : {}),
    }),
  );

  tools.push(
    createConnectorStatusTool({
      stellaDataDir: options.stellaDataDir,
      ...(options.getCloudBackendAuth
        ? { getCloudBackendAuth: options.getCloudBackendAuth }
        : {}),
      ...(options.requestConnectorConnection
        ? { requestConnectorConnection: options.requestConnectorConnection }
        : {}),
    }),
  );

  tools.push(connectPlanTool);

  const driveAuth = options.getOwnerBackendAuth ?? options.getCloudBackendAuth;
  tools.push(
    createDriveTool({
      ...(driveAuth ? { getCloudBackendAuth: driveAuth } : {}),
      ...(options.driveBackend ? { backend: options.driveBackend } : {}),
    }),
  );

  tools.push(
    ...createDriveTransferTools({
      ...(driveAuth ? { getCloudBackendAuth: driveAuth } : {}),
    }),
  );

  tools.push(readTool);
  tools.push(grepTool);

  return tools;
};
