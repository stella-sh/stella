import type { ShellState } from "../shell.js";
import type {
  ToolContext,
  ToolDefinition,
  ToolHostOptions,
  ToolResult,
  ToolUpdateCallback,
} from "../types.js";

import { createGpuTool } from "./gpu.js";
import { createStepsTool } from "./activity.js";
import { applyPatchTool } from "./apply-patch.js";
import { editTool } from "./edit.js";
import { createExecCommandTool } from "./exec-command.js";
import { grepTool } from "./grep.js";
import { createHtmlTool } from "./html.js";
import { cloudSessionViewDataSetter, cloudSessionViewIndexer, cloudSessionViewKindSetter, cloudSessionViewLookup, cloudSessionViewPublisher, cloudSessionViewRemover, createViewTool, hostRendersViews } from "./view.js";
import { createImageGenTool } from "./image-gen.js";
import { createMediaJobTools, createXTools, type NativeApiToolOptions } from "./native-api.js";
import { createMapTool } from "./map.js";
import { createViewKitTool } from "./view-kit.js";
import { createMultiToolUseParallelTool } from "./multi-tool-use-parallel.js";
import { createCodeTool } from "./code.js";
import { readTool } from "./read.js";
import { createAskUserTool } from "./ask-user.js";
import {
  createRequestSecureInputTool,
  createUseSecureValueTool,
} from "./secure-input.js";
import { createScheduleTool } from "./schedule-manage.js";
import { createEmailTool } from "./email-tool.js";
import { createMessagesTool } from "./messages-tool.js";
import { createConnectorStatusTool } from "./connector-status.js";
import { connectPlanTool } from "./connect-plan.js";
import { createStellaUsageTool } from "./stella-usage.js";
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
  const native: NativeApiToolOptions = {
    stellaDataDir: options.stellaDataDir,
    ...(options.requestMedia ? { requestMedia: options.requestMedia } : {}),
    ...(options.requestXApi ? { requestXApi: options.requestXApi } : {}),
    ...(options.getCloudBackendAuth ? { getCloudBackendAuth: options.getCloudBackendAuth } : {}),
    ...(options.getStellaSiteAuth ? { getStellaSiteAuth: options.getStellaSiteAuth } : {}),
    ...(options.mediaOutputDir ? { mediaOutputDir: options.mediaOutputDir } : {}),
    ...(options.mediaFileRoots ? { mediaFileRoots: options.mediaFileRoots } : {}),
  };
  tools.push(
    createImageGenTool({
      getCloudBackendAuth: options.getCloudBackendAuth,
      native,
    }),
  );
  tools.push(createGpuTool(options));
  tools.push(...createMediaJobTools(native), ...createXTools(native));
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
  if (options.activityWriter) tools.push(createStepsTool(options.activityWriter));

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
    const remove =
      options.removeView ??
      (ownerAuth ? cloudSessionViewRemover(ownerAuth) : undefined);
    tools.push(
      createViewTool({
        stellaDataDir: options.stellaDataDir,
        rendersHere: hostRendersViews(),
        ...(publish ? { publish } : {}),
        ...(setData ? { setData } : {}),
        ...(lookup ? { lookup } : {}),
        ...(remove ? { remove } : {}),
        ...(options.viewConversationId ? { conversationId: options.viewConversationId } : {}),
        ...(options.publishViewFiles ? { publishViewFiles: options.publishViewFiles } : {}),
        ...(options.shootView ? { shoot: options.shootView } : {}),
        ...(ownerAuth
          ? {
              index: cloudSessionViewIndexer(ownerAuth),
              setKind: cloudSessionViewKindSetter(ownerAuth),
            }
          : {}),
      }),
    );
    tools.push(createViewKitTool());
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
    createScheduleTool({
      ...(options.scheduleApi ? { scheduleApi: options.scheduleApi } : {}),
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
    createEmailTool({
      ...(options.getCloudBackendAuth
        ? { getCloudBackendAuth: options.getCloudBackendAuth }
        : {}),
    }),
  );

  tools.push(
    createMessagesTool({
      stellaDataDir: options.stellaDataDir,
      ...(options.getCloudBackendAuth ? { getCloudBackendAuth: options.getCloudBackendAuth } : {}),
      ...(options.requestMessages ? { requestMessages: options.requestMessages } : {}),
      ...(options.mediaFileRoots ? { mediaFileRoots: options.mediaFileRoots } : {}),
      ...(options.viewConversationId ? { viewConversationId: options.viewConversationId } : {}),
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
  if (process.env.VITE_STELLA_SELF_HOSTED !== "1") {
    tools.push(
      createStellaUsageTool({
        ...(options.getCloudBackendAuth ? { getCloudBackendAuth: options.getCloudBackendAuth } : {}),
      }),
    );
  }

  tools.push(readTool);
  tools.push(grepTool);

  return tools;
};
