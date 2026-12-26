import { ShellKeepers } from "./shell/keeper.js";
import { DRIVE_NOT_OPEN, driveOpened, driveOpenForWork, namesDrive, runsPrograms } from "../drive-sync/drive-access.js";
import { inWorkOf, OTHER_ACCOUNT_MESSAGE, workOf } from "../shared/work-accounts.js";
import { directCodeToolMessage } from "./code-call-guide.js";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { AGENT_IDS, getAgentDefinition } from "@stella/contracts/agent-runtime";
import { CHAT_SHOWN_TOOLS } from "@stella/contracts/code-nested-tools";
import { CODE_AGENT_TOOLS } from "@stella/contracts/worker-code-mode";

import type { Api, Model } from "@earendil-works/pi-ai";
import {
  APPLY_PATCH_TOOL_NAME,
  EDIT_TOOL_NAME,
  type FileEditAgentEngine,
  getFileEditToolFamily,
  WRITE_TOOL_NAME,
} from "./file-edit-policy.js";
import {
  TOOL_RESULT_AUTHORIZED_IMAGES,
  TOOL_RESULT_BROWSER_VALUES,
  TOOL_RESULT_MEMORY_READ,
  TOOL_RESULT_SHELL_CHANNELS,
  type ToolContext,
  type ToolHandler,
  type ToolHandlerExtras,
  type ToolMetadata,
  type ToolHostOptions,
  type ToolResult,
} from "./types.js";

import { log, logError, recoverStaleSecretFiles } from "./utils.js";
import type { TraceUpdate } from "@stella/contracts/backend/activity";
import { cloudSessionActivityWriter, type ActivityWriter } from "./defs/activity.js";
import { readLocalOwnerEndpoint } from "../local-owner-endpoint.js";
import {
  buildAgentShellEnvironment,
  createShellState,
  claimShellExit,
  listRunningTaskShells,
  listUntoldTaskShells,
  readRunningShell,
  listUntoldTaskExits,
  noteTaskShellsChanged,
  releaseShellExit,
  ackShellExit,
  shutdownManagedShells,
  waitForShellExit,
  watchShellExit,
  type ShellState,
} from "./shell.js";
import { createCommandIdleWatch, type CommandIdleNotice } from "../shared/command-idle-watch.js";
import { registerExtensionToolHandlers } from "./registry.js";
import { buildBuiltinTools } from "./defs/index.js";
import { AGENT_CONTROL_TOOL_NAMES } from "./defs/agent-orchestration-def.js";
import type { ToolDefinition as BuiltinToolDefinition } from "./types.js";
import {
  keepValues,
  sanitizeToolError,
  sanitizeToolResult,
  sanitizeToolVisibleText,
  TOOL_RESULT_SANITIZED,
} from "./safety.js";
import {
  redactSecureValues,
  redactSecureValuesInText,
} from "../shared/secure-value-redaction.js";
import { describeToolCatalogEntry, searchToolCatalog } from "./code-catalog.js";
import {
  CODE_TOOL_NAME,
  LEGACY_NODE_REPL_TOOL_NAME,
  toolRequiresExplicitApproval,
} from "./code-tool.js";
import type { NodeReplKernelRegistry } from "../computer-use/kernel.js";
import { createComputerUseSession } from "../computer-use/session.js";
import { createDiskMemory } from "../memory/disk-memory.js";
import {
  MEMORY_MERGE_AGENT_PREFIX,
  type MemoryClientRole,
  runMemoryRequest,
} from "@stella/node-shared/memory/memory-client.js";
import { loadLocalPreferences } from "@stella/node-shared/preferences/local-preferences.js";

const NODE_REPL_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  CODE_TOOL_NAME,
  LEGACY_NODE_REPL_TOOL_NAME,
  "multi_tool_use_parallel",
]);

import type { ToolDefinition } from "../extensions/types.js";
import type { HookEmitter } from "../extensions/hook-emitter.js";
import { runToolCallPipeline } from "./tool-call-pipeline.js";
import { registerSleepHold } from "../shared/sleep-holds.js";
import { countNestedToolCall } from "../shared/update-drain.js";
import { getToolArgumentPreparer } from "./argument-preparers.js";
import { historyReadOptions, historyReadView } from "@stella/contracts/history-search";
import { drawnPartsAsText } from "@stella/contracts/inline-views";

export type { ToolContext, ToolHandlerExtras, ToolResult };

export type ToolHost = ReturnType<typeof createToolHost>;

const MAX_INLINE_TOOL_DESCRIPTION_CHARS = 256_000;
const TOOL_DESCRIPTION_CHUNK_CHARS = 192_000;

export const createBrowserOnlyComputerUseSession = () =>
  createComputerUseSession(async () => {
    throw new Error(
      "Typed Computer Use is not available in browser-only cloud execution.",
    );
  });

const copyCallableMetadata = (
  tool: BuiltinToolDefinition | ToolDefinition,
): ToolMetadata => ({
  name: tool.name,
  ...(tool.label ? { label: tool.label } : {}),
  ...(tool.workingText ? { workingText: tool.workingText } : {}),
  description: tool.description,
  parameters: tool.parameters,
  ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
  ...(tool.resultSchema ? { resultSchema: tool.resultSchema } : {}),
  ...(tool.approval !== undefined ? { approval: tool.approval } : {}),
  ...(tool.sideEffects !== undefined ? { sideEffects: tool.sideEffects } : {}),
  ...("replay" in tool && tool.replay ? { replay: tool.replay } : {}),
  ...(tool.reversible !== undefined ? { reversible: tool.reversible } : {}),
  ...(tool.annotations ? { annotations: tool.annotations } : {}),
  ...(tool.demoted ? { demoted: tool.demoted } : {}),
  ...(tool.agentTypes ? { agentTypes: tool.agentTypes } : {}),
  ...("awaitsUser" in tool && tool.awaitsUser ? { awaitsUser: true } : {}),
});

const isReservedToolName = (name: string): boolean =>
  name.startsWith("$") || name === LEGACY_NODE_REPL_TOOL_NAME;

const reservedToolNameReason = (name: string): string =>
  name === LEGACY_NODE_REPL_TOOL_NAME
    ? '"node_repl" is reserved for legacy transcript compatibility; extensions must not advertise it because the public tool is "code".'
    : '"$" names belong to code-runtime intrinsics like tools.$search and tools.$describe.';

const isAgentAllowedForTool = (
  tool: { agentTypes?: readonly string[] },
  agentType: string | undefined,
): boolean => {
  if (!tool.agentTypes || tool.agentTypes.length === 0) return true;
  if (!agentType) return false;
  return tool.agentTypes.includes(agentType);
};

const isAgentControlToolWithheld = (
  toolName: string,
  parentOwned: boolean | undefined,
): boolean =>
  parentOwned === true && AGENT_CONTROL_TOOL_NAMES.includes(toolName);

const isReplToolReachable = (
  tool: ToolMetadata,
  allowedNames: ReadonlySet<string>,
  connectorProvider: string | undefined,
  agentType: string | undefined,
  parentOwned: boolean,
): boolean => {
  if (NODE_REPL_EXCLUDED_TOOL_NAMES.has(tool.name)) return false;
  if (!allowedNames.has(tool.name)) return false;
  if (toolRequiresExplicitApproval(tool.approval)) return false;
  if (!isAgentAllowedForTool(tool, agentType)) return false;
  if (isAgentControlToolWithheld(tool.name, parentOwned)) return false;
  const requiredProvider = tool.demoted?.requiredConnectorProvider;
  if (requiredProvider && requiredProvider !== connectorProvider) {
    return false;
  }
  return true;
};

export const collectReplSearchableTools = (
  tools: Iterable<ToolMetadata>,
  context: ToolContext,
): ToolMetadata[] => {
  const allowedNames = new Set(context.allowedToolNames ?? []);
  const connectorProvider = context.connectorDeliveryTarget?.provider;
  const parentOwned = Boolean(context.parentAgentId);
  const reachable: ToolMetadata[] = [];
  for (const tool of tools) {
    if (
      isReplToolReachable(
        tool,
        allowedNames,
        connectorProvider,
        context.agentType,
        parentOwned,
      )
    ) {
      reachable.push(tool);
    }
  }
  return reachable;
};

export const createToolHost = ({
  stellaAppDir,
  recoverStaleSecrets = true,
  enableShellShims = true,
  shellsEndWithTurn = false,
  allowCloudCode = false,
  browserSessionFactory,
  stellaDataDir,
  stellaBrowserBinPath: _stellaBrowserBinPath,
  stellaOfficeBinPath: _stellaOfficeBinPath,
  stellaComputerCliPath,
  stellaMediaCliPath,
  stellaXApiCliPath,
  cliBridgeSocketPath,
  askUser,
  requestSecureInput,
  useSecureValue,
  revealSecureValueForFill,
  requestBrowserExtensionConnect,
  requestConnectorConnection,
  scheduleApi,
  extensionTools,
  webSearch,
  getStellaSiteAuth,
  getCloudBackendAuth,
  getOwnerBackendAuth,
  codeConnectClient,
  cloudBrowser,
  codeMemoryRequest,
  codeHistoryQuery,
  agentHistoryQuery,
  deviceId,
  publishView,
  setViewData,
  lookupView,
  removeView,
  publishViewFiles,
  shootView,
  viewConversationId,
  activityWriter,
  requestGpu,
  requestMedia,
  requestXApi,
  mediaOutputDir,
  mediaFileRoots,
}: ToolHostOptions) => {
  const stateRoot = stellaDataDir ?? stellaAppDir;
  const toolCatalog = new Map<string, ToolMetadata>();

  const shellState: ShellState = createShellState(stateRoot, {
    enableShellShims,
    shellsEndWithTurn,
    stellaBrowserBinPath: _stellaBrowserBinPath,
    stellaOfficeBinPath: _stellaOfficeBinPath,
    stellaComputerCliPath,
    stellaMediaCliPath,
    stellaXApiCliPath,
    getStellaSiteAuth,
    getCloudBackendAuth,
    cliBridgeSocketPath,
  });
  const shellKeepers = shellState.keepers = new ShellKeepers(shellState);
  const releaseShellSleepHold = registerSleepHold({
    key: "shells",
    blocker: () =>
      [...shellState.shells.values()].some((shell) => shell.running) ? "shells" : null,
  });
  let toolCallHooks: Pick<HookEmitter, "emit"> | undefined;
  const executeToolCall = (
    toolName: string,
    toolArgs: Record<string, unknown>,
    context: ToolContext,
    signal?: AbortSignal,
    onUpdate?: ToolHandlerExtras["onUpdate"],
    onHeld?: ToolHandlerExtras["onHeld"],
  ): Promise<ToolResult> => {
    const parameters = toolCatalog.get(toolName)?.parameters;
    const prepareArguments = getToolArgumentPreparer(toolName);
    return runToolCallPipeline({
      toolName,
      args: toolArgs,
      context,
      ...(toolCallHooks ? { hookEmitter: toolCallHooks } : {}),
      ...(parameters && typeof parameters === "object"
        ? { parameters: parameters as Record<string, unknown> }
        : {}),
      ...(prepareArguments ? { prepareArguments } : {}),
      execute: (effectiveArgs) =>
        executeTool(toolName, effectiveArgs, context, signal, onUpdate, onHeld),
    });
  };
  const executeNestedToolCall = (
    toolName: string,
    toolArgs: Record<string, unknown>,
    context: ToolContext,
    signal?: AbortSignal,
    onUpdate?: ToolHandlerExtras["onUpdate"],
  ): Promise<ToolResult> => {
    const metadata = toolCatalog.get(toolName);
    if (toolRequiresExplicitApproval(metadata?.approval)) {
      return Promise.resolve({
        error: `${toolName} requires explicit approval and cannot be invoked from code or multi_tool_use_parallel. Call it directly so the approval flow can run.`,
      });
    }
    // Counted, never held: the call around it (a code cell) is already in, and holding this would hold that one.
    const leave = countNestedToolCall();
    return executeToolCall(toolName, toolArgs, context, signal, onUpdate).finally(leave);
  };
  /** Throws while another account is signed in than the one whose work is running. */
  const refuseOtherAccounts = () => void getCloudBackendAuth?.();
  const queryCodeHistory =
    codeHistoryQuery ??
    (async (
      args: Record<string, unknown>,
      context: ToolContext,
    ): Promise<unknown> => {
      if (
        (context.agentType && context.agentType !== AGENT_IDS.ORCHESTRATOR) ||
        args.op === "threads" ||
        (typeof args.thread === "string" && args.thread.trim())
      ) {
        if (!agentHistoryQuery)
          throw new Error("Your history is unavailable in this session.");
        return await agentHistoryQuery(args, context);
      }
      const auth = getCloudBackendAuth?.();
      if (!auth) {
        throw new Error("history is unavailable in this session.");
      }
      const response = await fetch(
        `${auth.baseUrl.replace(/\/+$/, "")}/conversations/${encodeURIComponent(
          context.conversationId,
        )}/history/query`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${auth.authToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...args, forModel: true }),
          signal: AbortSignal.timeout(30_000),
        },
      );
      const body = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) {
        const message =
          body && typeof body === "object" && "error" in body
            ? String((body as { error: unknown }).error)
            : `history request failed (${response.status}).`;
        throw new Error(message);
      }
      return body;
    });
  let nodeReplRegistryPromise: Promise<NodeReplKernelRegistry> | null = null;
  let nodeReplRegistryReady: NodeReplKernelRegistry | null = null;
  const getNodeReplRegistry = (): Promise<NodeReplKernelRegistry> => {
    if (nodeReplRegistryPromise) return nodeReplRegistryPromise;
    nodeReplRegistryPromise = (async () => {
      const [{ NodeReplKernelRegistry: Registry }, { TaskTabs }] =
        await Promise.all([
          import("../computer-use/kernel.js"),
          import("../browser-use/task-tabs.js"),
        ]);

      let loadedConnectClientPromise: Promise<
        import("../connectors/connect-service.js").ReplConnectClient
      > | null = null;
      const loadConnectClient = () =>
        (loadedConnectClientPromise ??= import(
          "../connectors/connect-service.js"
        ).then(({ createReplConnectClient }) =>
          createReplConnectClient({
            stellaAppDir: stateRoot,
            ...(cliBridgeSocketPath ? { cliBridgeSocketPath } : {}),
            ...(deviceId ? { deviceId } : {}),
            reservedToolNames: () => new Set(toolCatalog.keys()),
            onBridgeUnreachable: (message) =>
              logError("code connect bridge unreachable", message),
          }),
        ));
      const createLazyConnectClient = (
        resolveClient: () => Promise<
          import("../connectors/connect-service.js").ReplConnectClient
        >,
      ): import("../connectors/connect-service.js").ReplConnectClient => ({
        discover: async (query) => (await resolveClient()).discover(query),
        connectors: async () => (await resolveClient()).connectors(),
        addMcp: async (opts) => (await resolveClient()).addMcp(opts),
        remove: async (id) => (await resolveClient()).remove(id),
        tools: async () => (await resolveClient()).tools(),
        callTool: async (name, args) =>
          (await resolveClient()).callTool(name, args),
        // The services connected on this computer belong to whoever is signed in too.
        forCaller: (caller, run) =>
          workOf(
            caller.conversationId,
            createLazyConnectClient(async () => {
              const base = await resolveClient();
              return base.forCaller?.(caller, run) ?? base;
            }),
            refuseOtherAccounts,
          ),
      });
      const connectClient =
        codeConnectClient ?? createLazyConnectClient(loadConnectClient);

      type LoadedPlatformModules =
        | {
            kind: "win32";
            createWindowsComputerUseSession: typeof import("../computer-use/windows-session.js").createWindowsComputerUseSession;
            cleanupWindowsStellaComputerSessionDaemon: typeof import("../cli/stella-computer-windows.js").cleanupWindowsStellaComputerSessionDaemon;
          }
        | {
            kind: "darwin";
            createMacComputerUseSession: typeof import("../computer-use/stella-computer-executor.js").createMacComputerUseSession;
            releaseMacStellaComputerSession: typeof import("../computer-use/stella-computer-executor.js").releaseMacStellaComputerSession;
          }
        | {
            kind: "linux";
            createLinuxComputerUseSession: typeof import("../computer-use/linux-session.js").createLinuxComputerUseSession;
            releaseLinuxComputerSession: typeof import("../computer-use/linux-session.js").releaseLinuxComputerSession;
          }
        | { kind: "other" };
      let platformModulesPromise: Promise<LoadedPlatformModules> | null = null;
      const loadPlatformModules = (): Promise<LoadedPlatformModules> => {
        if (platformModulesPromise) return platformModulesPromise;
        platformModulesPromise =
          process.platform === "win32"
            ? Promise.all([
                import("../computer-use/windows-session.js"),
                import("../cli/stella-computer-windows.js"),
              ]).then(([win, winCli]) => ({
                kind: "win32" as const,
                createWindowsComputerUseSession:
                  win.createWindowsComputerUseSession,
                cleanupWindowsStellaComputerSessionDaemon:
                  winCli.cleanupWindowsStellaComputerSessionDaemon,
              }))
            : process.platform === "darwin"
              ? import("../computer-use/stella-computer-executor.js").then(
                  (mac) => ({
                    kind: "darwin" as const,
                    createMacComputerUseSession:
                      mac.createMacComputerUseSession,
                    releaseMacStellaComputerSession:
                      mac.releaseMacStellaComputerSession,
                  }),
                )
              : !browserSessionFactory && process.platform === "linux"
                ? import("../computer-use/linux-session.js").then((linux) => ({
                    kind: "linux" as const,
                    createLinuxComputerUseSession:
                      linux.createLinuxComputerUseSession,
                    releaseLinuxComputerSession:
                      linux.releaseLinuxComputerSession,
                  }))
                : Promise.resolve({ kind: "other" as const });
        return platformModulesPromise;
      };

      const listConnectorTools = () =>
        connectClient.tools().catch((error: unknown) => {
          logError("connector tools unavailable", error);
          return [];
        });
      return new Registry({
        browserBinPath: _stellaBrowserBinPath,
        ...(stellaDataDir
          ? {
              taskTabs: new TaskTabs(
                path.join(stellaDataDir, "browser-task-tabs.json"),
              ),
            }
          : {}),
        ...(requestBrowserExtensionConnect
          ? { requestBrowserExtensionConnect }
          : {}),
        sessionFactory: ({ sessionId, getSignal, timeoutMs }) => {
          if (browserSessionFactory && process.platform !== "win32" && process.platform !== "darwin") {
            return createBrowserOnlyComputerUseSession();
          }
          let innerSession: Promise<import("../computer-use/session.js").ComputerUseSession> | null = null;
          const resolveSession = () =>
            (innerSession ??= loadPlatformModules().then((platformModules) => {
              if (platformModules.kind === "win32") {
                return platformModules.createWindowsComputerUseSession();
              }
              if (platformModules.kind === "darwin") {
                return platformModules.createMacComputerUseSession({
                  sessionId,
                  getSignal,
                  commandTimeoutMs: timeoutMs,
                  ...(cliBridgeSocketPath ? { cliBridgeSocketPath } : {}),
                });
              }
              if (platformModules.kind === "linux") {
                return platformModules.createLinuxComputerUseSession();
              }
              return createComputerUseSession(async () => {
                throw new Error(
                  `Typed Computer Use is not available on ${process.platform}.`,
                );
              });
            }));
          return createComputerUseSession(async (request, requestOptions) =>
            (await resolveSession()).request(request, requestOptions),
          );
        },
        ...(browserSessionFactory ? { browserSessionFactory } : {}),
        disposeSession: async (sessionId) => {
          if (!platformModulesPromise) return;
          const platformModules = await platformModulesPromise;
          if (platformModules.kind === "win32") {
            await platformModules.cleanupWindowsStellaComputerSessionDaemon(
              sessionId,
            );
          } else if (platformModules.kind === "darwin") {
            await platformModules.releaseMacStellaComputerSession(sessionId);
          } else if (platformModules.kind === "linux") {
            await platformModules.releaseLinuxComputerSession(sessionId);
          }
        },
        executeTool: executeNestedToolCall,
        // Bash here is this host's own handler, which keeps stdout and stderr apart on request.
        nativeShellChannels: true,
        toolHoldsCell: (toolName) =>
          toolCatalog.get(toolName)?.awaitsUser === true ||
          toolName === "gpu" ||
          CHAT_SHOWN_TOOLS.has(toolName),
        searchTools: async (query, context, limit) =>
          searchToolCatalog(
            [
              ...(context.codeAgentTools ?? []),
              ...collectReplSearchableTools(toolCatalog.values(), context),
              ...(await listConnectorTools()),
            ],
            query,
            limit,
          ),
        ...(stellaDataDir
          ? {
              memory: (() => {
                let diskMemory: Record<
                  MemoryClientRole,
                  ReturnType<typeof createDiskMemory> | null
                > | null = null;
                return {
                  available: (context: ToolContext) =>
                    !context.agentId?.startsWith(MEMORY_MERGE_AGENT_PREFIX),
                  call: async (args: Record<string, unknown>, context: ToolContext) => {
                    if (codeMemoryRequest) return await codeMemoryRequest(args);
                    inWorkOf(context.conversationId, refuseOtherAccounts);
                    const role =
                      context.agentType === AGENT_IDS.ORCHESTRATOR
                        ? "orchestrator"
                        : "worker";
                    diskMemory ??= {
                      orchestrator: null,
                      worker: null,
                    };
                    diskMemory[role] ??= createDiskMemory(
                      stellaDataDir,
                      () => loadLocalPreferences(stellaDataDir).memoryEnabled,
                      role,
                    );
                    return await runMemoryRequest(diskMemory[role], args);
                  },
                };
              })(),
            }
          : {}),
        queryHistory: async (args, context) => {
          const view =
            args.op === "read" && args.raw !== true
              ? historyReadOptions(args)
              : undefined;
          const result = await inWorkOf(context.conversationId, () => queryCodeHistory(args, context));
          return view ? historyReadView(result, view, drawnPartsAsText) : result;
        },
        toolParameters: (name) => toolCatalog.get(name)?.parameters,
        describeTool: async (name, context, cursor) => {
          const allowedNames = new Set(context.allowedToolNames ?? []);
          const connectorProvider = context.connectorDeliveryTarget?.provider;
          const parentOwned = Boolean(context.parentAgentId);
          const catalogCandidate = toolCatalog.get(name);
          const tool =
            context.codeAgentTools?.find((entry) => entry.name === name) ??
            (catalogCandidate &&
            isReplToolReachable(
              catalogCandidate,
              allowedNames,
              connectorProvider,
              context.agentType,
              parentOwned,
            )
              ? catalogCandidate
              : undefined) ??
            (await listConnectorTools()).find((entry) => entry.name === name);
          if (!tool) {
            const reachable = new Set(
              collectReplSearchableTools(toolCatalog.values(), context).map(
                (entry) => entry.name,
              ),
            );
            throw new Error(
              directCodeToolMessage(name, reachable) ??
                (context.codeAgentTools && CODE_AGENT_TOOLS.includes(name)
                  ? `tools.${name} isn't available to you here; your agent tools are ${context.codeAgentTools.map((entry) => `tools.${entry.name}`).join(", ") || "none"}.`
                  : undefined) ??
                `Tool "${name}" is unknown or not available to describe in this context.`,
            );
          }

          const description = describeToolCatalogEntry(tool);
          const serialized = JSON.stringify(description);
          if (serialized.length <= MAX_INLINE_TOOL_DESCRIPTION_CHARS) {
            if (cursor !== undefined && cursor !== 0) {
              throw new Error(
                `Tool "${name}" does not have another description page.`,
              );
            }
            return description;
          }

          const start = cursor ?? 0;
          if (start >= serialized.length) {
            throw new Error(
              `Tool "${name}" description cursor is past the end of the document.`,
            );
          }
          let end = Math.min(
            serialized.length,
            start + TOOL_DESCRIPTION_CHUNK_CHARS,
          );
          if (
            end < serialized.length &&
            /[\uD800-\uDBFF]/.test(serialized.charAt(end - 1))
          ) {
            end -= 1;
          }
          const nextCursor = end < serialized.length ? end : undefined;
          return {
            name,
            complete: nextCursor === undefined,
            format: "lossless-json-chunks",
            totalChars: serialized.length,
            totalBytes: Buffer.byteLength(serialized, "utf8"),
            sha256: createHash("sha256").update(serialized).digest("hex"),
            cursor: start,
            chunk: serialized.slice(start, end),
            ...(nextCursor !== undefined ? { nextCursor } : {}),
            instruction:
              "Concatenate chunk values in cursor order, requesting each nextCursor with await tools.$describe(name, { cursor: nextCursor }), then JSON.parse the exact combined string. No schema fields were clipped.",
          };
        },
        connectClient,
        ...(cloudBrowser ? { cloudBrowser } : {}),
      });
    })();
    void nodeReplRegistryPromise.then(
      (registry) => {
        nodeReplRegistryReady = registry;
        registry.onJobsChanged = () => noteTaskShellsChanged(shellState);
      },
      () => undefined,
    );
    return nodeReplRegistryPromise;
  };

  if (recoverStaleSecrets) {
    if (stellaDataDir) void rm(path.join(stellaDataDir, "state", "code-wrong-calls.jsonl"), { force: true }).catch(() => undefined);
    void recoverStaleSecretFiles(stateRoot)
      .then((result) => {
        if (result.recovered > 0 || result.skipped > 0) {
          log("Recovered stale secret mounts", result);
        }
      })
      .catch((error) => {
        logError("Failed to recover stale secret mounts", error);
      });
  }

  const handlers: Record<string, ToolHandler> = {};

  // Both the trace and the checklist belong to the conversation's owner. Private chats
  // stay on this device even when signed in, including while its local store is starting.
  const auth = getOwnerBackendAuth ?? getCloudBackendAuth;
  const ownerActivity = activityWriter ?? (auth ? cloudSessionActivityWriter(auth) : undefined);
  const localActivity = cloudSessionActivityWriter(() => {
    const local = readLocalOwnerEndpoint(stellaDataDir);
    return local ? { baseUrl: local.baseUrl, authToken: local.token } : null;
  });
  const activityFor = (conversationId: string) => conversationId.startsWith("local_") ? localActivity : ownerActivity;
  const taskActivity: ActivityWriter = {
    trace: async (args) => activityFor(args.conversationId)?.trace(args),
    steps: async (args) => {
      const writer = activityFor(args.conversationId);
      if (!writer) throw new Error("Activity isn't available here.");
      return writer.steps(args);
    },
  };

  const builtinToolOptions: Parameters<typeof buildBuiltinTools>[0] = {
    stellaAppDir,
    stellaDataDir: stateRoot,
    stellaBrowserBinPath: _stellaBrowserBinPath,
    stellaOfficeBinPath: _stellaOfficeBinPath,
    stellaComputerCliPath,
    stellaMediaCliPath,
    stellaXApiCliPath,
    askUser,
    requestSecureInput,
    useSecureValue,
    ...(revealSecureValueForFill ? { revealSecureValueForFill } : {}),
    ...(requestBrowserExtensionConnect
      ? { requestBrowserExtensionConnect }
      : {}),
    ...(requestConnectorConnection ? { requestConnectorConnection } : {}),
    scheduleApi,
    extensionTools,
    webSearch,
    getStellaSiteAuth,
    getCloudBackendAuth,
    ...(getOwnerBackendAuth ? { getOwnerBackendAuth } : {}),
    ...(publishView ? { publishView } : {}),
    ...(setViewData ? { setViewData } : {}),
    ...(lookupView ? { lookupView } : {}),
    ...(removeView ? { removeView } : {}),
    ...(publishViewFiles ? { publishViewFiles } : {}),
    ...(shootView ? { shootView } : {}),
    ...(viewConversationId ? { viewConversationId } : {}),
    ...(ownerActivity ? { activityWriter: taskActivity } : {}),
    ...(requestGpu ? { requestGpu } : {}),
    ...(requestMedia ? { requestMedia } : {}),
    ...(requestXApi ? { requestXApi } : {}),
    ...(mediaOutputDir ? { mediaOutputDir } : {}),
    ...(mediaFileRoots ? { mediaFileRoots } : {}),
    shellState,
    nodeReplRegistry: getNodeReplRegistry,
    executeTool: executeNestedToolCall,
  };
  const builtinToolNames = new Set<string>();
  const checkBuiltinNames = (tools: readonly BuiltinToolDefinition[]) => {
    for (const tool of tools) {
      if (isReservedToolName(tool.name)) {
        throw new Error(
          `Built-in tool "${tool.name}" uses a reserved name; ${reservedToolNameReason(tool.name)}`,
        );
      }
    }
  };
  const registerBuiltinTools = (tools: readonly BuiltinToolDefinition[]) => {
    for (const tool of tools) {
      toolCatalog.set(tool.name, copyCallableMetadata(tool));
      handlers[tool.name] = (args, context, extras) =>
        tool.execute(args, context, extras);
      builtinToolNames.add(tool.name);
    }
  };
  const startupBuiltinTools = buildBuiltinTools(builtinToolOptions);
  checkBuiltinNames(startupBuiltinTools);
  registerBuiltinTools(startupBuiltinTools);

  const acceptedStartupExtensionTools = (extensionTools ?? []).filter(
    (tool) => {
      if (isReservedToolName(tool.name)) {
        logError(
          `Extension tool "${tool.name}" uses a reserved name; skipping registration. ${reservedToolNameReason(tool.name)}`,
        );
        return false;
      }
      if (builtinToolNames.has(tool.name)) {
        logError(
          `Extension tool "${tool.name}" collides with a built-in tool name; skipping registration. Rename the extension tool to avoid the collision.`,
        );
        return false;
      }
      return true;
    },
  );
  registerExtensionToolHandlers(handlers, acceptedStartupExtensionTools);
  for (const tool of acceptedStartupExtensionTools) {
    toolCatalog.set(tool.name, copyCallableMetadata(tool));
  }

  const executeTool = (
    toolName: string,
    toolArgs: Record<string, unknown>,
    context: ToolContext,
    signal?: AbortSignal,
    onUpdate?: ToolHandlerExtras["onUpdate"],
    onHeld?: ToolHandlerExtras["onHeld"],
  ): Promise<ToolResult> =>
    inWorkOf(context.conversationId, async () => {
      try {
        // The Drive folder holds the files of whoever is signed in. A GPU rental reads any refusal as a lost request.
        const inDrive = namesDrive(toolArgs, stellaDataDir && path.join(stellaDataDir, "drive"), context.agentWorkingDirectory);
        if (toolName === "gpu" || inDrive) refuseOtherAccounts();
        if (inDrive && !(await driveOpened(signal))) return { error: `${DRIVE_NOT_OPEN} Go on without the Drive, or try again in a minute.` };
        if (!inDrive && runsPrograms(toolName) && !(await driveOpenForWork(signal))) return { error: `${DRIVE_NOT_OPEN} Try again in a minute.` };
      } catch (error) {
        return { error: (error as Error).message };
      }
      const result = await runTool(toolName, toolArgs, context, signal, onUpdate, onHeld);
      // A tool that could do without the sign-in keeps its result.
      return result.error?.includes(OTHER_ACCOUNT_MESSAGE) ? { error: OTHER_ACCOUNT_MESSAGE } : result;
    });

  const runTool = async (
    toolName: string,
    toolArgs: Record<string, unknown>,
    context: ToolContext,
    signal?: AbortSignal,
    onUpdate?: ToolHandlerExtras["onUpdate"],
    onHeld?: ToolHandlerExtras["onHeld"],
  ): Promise<ToolResult> => {
    const extras: ToolHandlerExtras = {
      ...(signal ? { signal } : {}),
      ...(onUpdate ? { onUpdate } : {}),
      ...(onHeld ? { onHeld } : {}),
    };
    log(`Executing tool: ${toolName}`, {
      args: toolArgs,
      context,
    });

    if (context.executionHost === "sandbox") {
      const workspaceRoot = context.toolWorkspaceRoot?.trim();
      if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
        throw new Error(
          "Sandbox tool execution requires an absolute workspace boundary.",
        );
      }
    }

    if (
      context.executionHost === "sandbox" &&
      (toolName === "code" || toolName === LEGACY_NODE_REPL_TOOL_NAME) &&
      !allowCloudCode
    ) {
      return {
        error: `${toolName} is not available in sandbox execution.`,
      } satisfies ToolResult;
    }

    if (isAgentControlToolWithheld(toolName, Boolean(context.parentAgentId))) {
      return {
        error: `${toolName} is not available to a subagent. Complete the work in this task and report the result to the agent that started you.`,
      };
    }

    const catalogEntry = toolCatalog.get(toolName);
    if (
      catalogEntry &&
      !isAgentAllowedForTool(catalogEntry, context.agentType)
    ) {
      const allowed = catalogEntry.agentTypes ?? [];
      const formatAllowedAgent = (id: string): string => {
        if (id === AGENT_IDS.ORCHESTRATOR) return "the orchestrator";
        const def = getAgentDefinition(id);
        return def?.name ? `the ${def.name} agent` : `the ${id} agent`;
      };
      const formatted =
        allowed.length === 1
          ? formatAllowedAgent(allowed[0]!)
          : allowed.map(formatAllowedAgent).join(", ");
      return {
        error: `${toolName} is only available to ${formatted}.`,
      } satisfies ToolResult;
    }

    const handler = handlers[toolName];
    if (!handler) {
      const available = Object.keys(handlers);
      logError(`Unknown tool: ${toolName}. Available tools:`, available);
      return { error: `Unknown tool: ${toolName}` } satisfies ToolResult;
    }

    const startedAt = Date.now();
    try {
      const rawResult = await handler(toolArgs, context, extras);
      const authorizedImages = rawResult[TOOL_RESULT_AUTHORIZED_IMAGES];
      const memoryRead = rawResult[TOOL_RESULT_MEMORY_READ];
      const rawChannels = rawResult[TOOL_RESULT_SHELL_CHANNELS];
      const browserValues = rawResult[TOOL_RESULT_BROWSER_VALUES];
      const result = await redactSecureValues(
        sanitizeToolResult(rawResult, keepValues(browserValues)),
      );
      if (rawChannels && Object.isExtensible(result)) {
        // stdout and stderr kept apart get every redaction the result text gets.
        const [stdout, stderr] = await Promise.all([
          redactSecureValuesInText(sanitizeToolVisibleText(rawChannels.stdout)),
          redactSecureValuesInText(sanitizeToolVisibleText(rawChannels.stderr)),
        ]);
        Object.defineProperty(result, TOOL_RESULT_SHELL_CHANNELS, {
          configurable: true,
          enumerable: false,
          value: { stdout, stderr },
          writable: false,
        });
      }
      if (Object.isExtensible(result)) {
        Object.defineProperty(result, TOOL_RESULT_SANITIZED, {
          configurable: true,
          enumerable: false,
          value: true,
          writable: false,
        });
      }
      if (browserValues) {
        Object.defineProperty(result, TOOL_RESULT_BROWSER_VALUES, {
          configurable: false,
          enumerable: true,
          value: browserValues,
          writable: false,
        });
      }
      if (authorizedImages) {
        Object.defineProperty(result, TOOL_RESULT_AUTHORIZED_IMAGES, {
          configurable: false,
          enumerable: false,
          value: authorizedImages,
          writable: false,
        });
      }
      if (memoryRead) {
        Object.defineProperty(result, TOOL_RESULT_MEMORY_READ, {
          configurable: false,
          enumerable: false,
          value: memoryRead,
          writable: false,
        });
      }
      const duration = Date.now() - startedAt;
      log(`Tool ${toolName} completed in ${duration}ms`, {
        hasResult: "result" in result,
        hasError: "error" in result,
        resultPreview: result.error
          ? result.error.slice(0, 500)
          : typeof result.result === "string"
            ? result.result.slice(0, 500)
            : "(non-string result)",
      });
      return result;
    } catch (error) {
      const duration = Date.now() - startedAt;
      const message = await redactSecureValuesInText(
        sanitizeToolError(
          `Tool ${toolName} failed: ${(error as Error).message}`,
        ),
      );
      const stack = await redactSecureValuesInText(
        sanitizeToolVisibleText(String((error as Error)?.stack ?? "")),
      );
      logError(`Tool ${toolName} threw after ${duration}ms: ${message}`, stack);
      return { error: message };
    }
  };

  const killAllShells = () => shutdownManagedShells(shellState);

  const commandIdle = createCommandIdleWatch({
    report: (error) => console.warn("[shell] checking a background command's processes failed", error),
  });
  const watchShellIdle = (sessionId: string, onIdle: (notice: CommandIdleNotice) => void): (() => void) => {
    if (!shellState.shells.get(sessionId)?.running) return () => {};
    return commandIdle.watch(
      {
        key: sessionId,
        pid: () => readRunningShell(shellState, sessionId)?.pid,
        outputMark: () => shellState.shells.get(sessionId)?.outputCursorBytes ?? 0,
      },
      onIdle,
    );
  };

  const stopTaskShell = async (sessionId: string) => {
    const shell = shellState.shells.get(sessionId);
    if (!shell) {
      await nodeReplRegistryReady?.stopJob(sessionId);
      return;
    }
    if (shell.running) {
      shell.stoppedWithTask = true;
      shell.kill();
    }
    await waitForShellExit(shell, 1_500);
  };

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      releaseShellSleepHold();
      commandIdle.dispose();
      await shutdownManagedShells(shellState);
      shellKeepers.close();
      if (nodeReplRegistryPromise) {
        const registry = await nodeReplRegistryPromise.catch(() => null);
        await registry?.dispose();
      }
    })();
    return shutdownPromise;
  };

  const catalogCache = new Map<string, ToolMetadata[]>();
  const invalidateCatalogCache = () => {
    catalogCache.clear();
  };

  const getToolCatalog = (
    agentType?: string,
    options?: {
      model?: Pick<Model<Api>, "api" | "provider" | "id" | "name">;
      agentEngine?: FileEditAgentEngine;
      parentOwned?: boolean;
    },
  ) => {
    const fileEditToolFamily = getFileEditToolFamily({
      agentType,
      model: options?.model,
      agentEngine: options?.agentEngine,
    });
    const cacheKey = `${agentType ?? ""}\0${fileEditToolFamily}\0${options?.parentOwned === true ? "1" : "0"}`;
    const cached = catalogCache.get(cacheKey);
    if (cached) return cached;
    const filtered: ToolMetadata[] = [];
    for (const tool of toolCatalog.values()) {
      if (!isAgentAllowedForTool(tool, agentType)) continue;
      if (isAgentControlToolWithheld(tool.name, options?.parentOwned)) {
        continue;
      }
      if (
        fileEditToolFamily === "write_edit" &&
        tool.name === APPLY_PATCH_TOOL_NAME
      ) {
        continue;
      }
      if (
        fileEditToolFamily === "apply_patch" &&
        (tool.name === WRITE_TOOL_NAME || tool.name === EDIT_TOOL_NAME)
      ) {
        continue;
      }
      filtered.push(tool);
    }
    catalogCache.set(cacheKey, filtered);
    return filtered;
  };

  const extensionToolNames = new Set<string>();

  return {
    executeTool,
    executeToolCall,
    setToolCallHooks: (hooks: Pick<HookEmitter, "emit"> | undefined) => {
      toolCallHooks = hooks;
    },
    getToolCatalog,
    getHandlerNames: () => Object.keys(handlers),
    shellKeepers,
    getShells: () => Array.from(shellState.shells.values()),
    buildAgentShellEnvironment: (context: ToolContext, cwd: string) =>
      buildAgentShellEnvironment(shellState, context, cwd),
    listRunningShellSessionIds: (sessionIds?: string[]) => {
      const scope = sessionIds ? new Set(sessionIds) : null;
      const running: string[] = [];
      for (const shell of shellState.shells.values()) {
        if (!shell.running) continue;
        if (scope && !scope.has(shell.id)) continue;
        running.push(shell.id);
      }
      return running;
    },
    listRunningTaskShells: () => [
      ...listRunningTaskShells(shellState),
      ...(nodeReplRegistryReady?.listRunningJobs() ?? []),
    ],
    onTaskShellsChanged: (listener: (() => void) | undefined) => {
      shellState.onTaskShellsChanged = listener;
    },
    watchShellExit: (sessionId: string, listener: () => void) =>
      !shellState.shells.has(sessionId) && nodeReplRegistryReady?.hasJob(sessionId)
        ? nodeReplRegistryReady.watchJobExit(sessionId, listener)
        : watchShellExit(shellState, sessionId, listener),
    listUntoldTaskShells: (agentId: string) => [
      ...listUntoldTaskShells(shellState, agentId),
      ...(nodeReplRegistryReady?.listUntoldJobs(agentId) ?? []),
    ],
    claimShellExit: (sessionId: string) => {
      if (!shellState.shells.has(sessionId) && nodeReplRegistryReady?.hasJob(sessionId)) {
        return nodeReplRegistryReady.claimJobExit(sessionId);
      }
      return claimShellExit(shellState, sessionId);
    },
    ackShellExit: (sessionId: string) => {
      if (!shellState.shells.has(sessionId) && nodeReplRegistryReady?.hasJob(sessionId)) {
        nodeReplRegistryReady.ackJobExit(sessionId);
        return;
      }
      ackShellExit(shellState, sessionId);
      noteTaskShellsChanged(shellState);
    },
    watchShellIdle,
    readRunningShell: (sessionId: string) => readRunningShell(shellState, sessionId),
    listUntoldTaskExits: () => [
      ...listUntoldTaskExits(shellState),
      ...(nodeReplRegistryReady?.listUntoldJobExits() ?? []),
    ],
    releaseShellExit: (sessionId: string) => {
      if (!shellState.shells.has(sessionId) && nodeReplRegistryReady?.hasJob(sessionId)) {
        nodeReplRegistryReady.releaseJobExit(sessionId);
        return;
      }
      releaseShellExit(shellState, sessionId);
    },
    traceTask: (args: { conversationId: string; agentId: string } & TraceUpdate): void => {
      void inWorkOf(args.conversationId, () => taskActivity.trace(args)).catch(() => undefined);
    },
    prepareCodeRuntime: (context: ToolContext): void => {
      void getNodeReplRegistry()
        .then((registry) => registry.prepareKernel(context))
        .catch(() => undefined);
    },
    endAgentCodeRuntime: (agentId: string): Promise<number> =>
      nodeReplRegistryPromise
        ? nodeReplRegistryPromise.then(
            (registry) => registry.endAgent(agentId),
            () => 0,
          )
        : Promise.resolve(0),
    releaseAgentComputerSessions: (agentId: string) =>
      nodeReplRegistryPromise
        ? nodeReplRegistryPromise.then(
            (registry) => registry.releaseAgentNativeSessions(agentId),
            () => undefined,
          )
        : Promise.resolve(),
    browserTaskStarted: (agentId: string) => {
      if (nodeReplRegistryPromise) {
        void nodeReplRegistryPromise.then(
          (registry) => registry.browserTaskStarted(agentId),
          () => undefined,
        );
      }
    },
    browserTaskEnded: (agentId: string, keepTabs: boolean, report?: string) =>
      nodeReplRegistryPromise
        ? nodeReplRegistryPromise.then(
            (registry) => registry.browserTaskEnded(agentId, keepTabs, report),
            () => undefined,
          )
        : Promise.resolve(),
    killAllShells,
    stopTaskShell,
    shutdown,
    registerExtensionTools: (tools: ToolDefinition[]) => {
      const accepted: ToolDefinition[] = [];
      for (const tool of tools) {
        if (isReservedToolName(tool.name)) {
          logError(
            `Extension tool "${tool.name}" uses a reserved name; skipping registration. ${reservedToolNameReason(tool.name)}`,
          );
          continue;
        }
        if (builtinToolNames.has(tool.name)) {
          logError(
            `Extension tool "${tool.name}" collides with a built-in tool name; skipping registration. Rename the extension tool to avoid the collision.`,
          );
          continue;
        }
        accepted.push(tool);
      }
      registerExtensionToolHandlers(handlers, accepted);
      for (const tool of accepted) {
        toolCatalog.set(tool.name, copyCallableMetadata(tool));
        extensionToolNames.add(tool.name);
      }
      if (accepted.length > 0) invalidateCatalogCache();
    },
    unregisterExtensionTools: () => {
      for (const name of extensionToolNames) {
        toolCatalog.delete(name);
        delete handlers[name];
      }
      if (extensionToolNames.size > 0) invalidateCatalogCache();
      extensionToolNames.clear();
    },
  };
};
