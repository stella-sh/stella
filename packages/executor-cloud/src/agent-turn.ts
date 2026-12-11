import type { CloudTurnAttemptPaths } from "@stella/contracts/cloud-turn-attempt";
import { claudeTaskStepIngester } from "@stella/runtime/kernel/integrations/claude-code-native-tools.js";
import {
  readFile,
  mkdir,
  rm,
} from "node:fs/promises";
import path from "node:path";
import * as Effect from "effect/Effect";
import type { AgentMessage } from "@stella/runtime/kernel/agent-core/types.js";
import {
  extractDriveLinkPaths,
  extractLocalFileLinkPaths,
} from "@stella/contracts/local-file-links";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import {
  parseCloudAgentSystemPrompt,
  type CloudCliTurnRoleInput,
} from "@stella/contracts/cloud-orchestrator-cli";
import type { ToolContext } from "@stella/runtime/kernel/tools/host.js";
import {
  createClaudeCodeToolMcpHost,
  type ClaudeCodeToolMcpHost,
} from "@stella/runtime/kernel/integrations/claude-code-tool-mcp-host.js";
import { buildClaudeCodeNativeToolRuntimePrompt } from "@stella/runtime/kernel/integrations/claude-code-session-runtime.js";
import {
  type ToolMetadata,
  type ToolResult,
  type ToolUpdateCallback,
} from "@stella/runtime/kernel/tools/types.js";
import { openAgentInbox } from "./agent-inbox.js";
import {
  CLOUD_AGENT_MESSAGE_PATH,
  type CloudAgentMessageRequest,
  type CloudAgentMessageResponse,
} from "./cloud-agent-message-protocol.js";
import { toDriveFile, type ProducedFileReport } from "./produced-files.js";
import { writeBackDrive } from "./drive-writeback.js";
import {
  buildGeneralAgentPrompt,
  type GeneralAgentPromptSkills,
} from "./general-agent-prompt.js";
import type { DriveViewLink } from "./drive-view.js";
import { cloudGeneralToolNames } from "./cloud-general-tools.js";
import { CLOUD_ACTIVITY_PATH, type CloudStepsRequest } from "./cloud-activity-protocol.js";
import { cloudCatalogToolHost, resolveCloudAgentToolCatalog, withCodePrompt } from "./cloud-agent-tools-catalog.js";
import { attachCodeKeeper, type CodeKeeperClient } from "./code-keeper-client.js";
import {
  CLOUD_VIEW_PATH,
  type CloudViewDataRequest,
  type CloudViewDataResponse,
  type CloudViewLookupRequest,
  type CloudViewLookupResponse,
  type CloudViewRequest,
  type CloudViewResponse,
  type CloudViewShotRequest,
  type CloudViewShotResponse,
} from "./cloud-view-protocol.js";
import type { AgentBackgroundWork } from "./code-wake-protocol.js";
import { backgroundWakers, backgroundWorkOf, type AgentToolReply, type CodeKeeperRpc, type KeeperBackground, type PostReply } from "./code-keeper-protocol.js";
import { CLOUD_AGENT_MOVE_TOOL, runCloudAgentMove } from "./cloud-agent-move.js";
import { cloudAgentBrief, createCloudAgentHandoff } from "./cloud-agent-handoff.js";
import { CONTEXT_HANDOFF_TOOL } from "@stella/contracts/context-handoff";
import {
  CLOUD_AGENT_MESSAGE_TOOL,
  createCloudAgentMessenger,
} from "./cloud-agent-message.js";
import { WAKERS_MAX, isTeammateWaker, quietEndVerdict, starterMessageSender, unansweredTeammates } from "@stella/contracts/agent-waiting";
import {
  finishedBefore,
  IDLE_STOP_NUDGE,
  idleWaitingFor,
  STARTER_REPLY_WAKER,
  silentEndReport,
} from "@stella/contracts/agent-messaging";
import {
  toolStateDir,
  worldDriveWorkspace,
  WORLD_ROOT,
} from "./workspace-paths.js";
import {
  pullWorldProjection,
  pushWorldProjection,
  notSavedNotice,
  renewableWorldAccess,
  type WorldSyncAccess,
} from "./world-sync.js";
import {
  CLOUD_WORLD_CAPABILITY_PATH,
  type CloudWorldCapabilityRequest,
  type CloudWorldCapabilityResponse,
} from "./cloud-world-capability-protocol.js";
import {
  cloudAgentProgressFromStream,
  cloudClaudeRoleProfile,
  nativeHistoryCursorFromMessages,
  nativeHistoryCursorFromRows,
  parseCloudClaudeAccountInput,
  runNativeAgentTurn,
  type CloudClaudeAccountInput,
} from "./native-agent-turn.js";
import {
  commitTurnStateBeforeTranscript,
  createBuilderFallbackAgentTurnResult,
  previousNativeStateIntegrityKeys,
  type AgentTurnInput,
  type AgentTurnResult,
  type AgentTurnTerminalResult,
} from "./turn-state-helpers.js";
export {
  commitTurnStateBeforeTranscript,
  createBuilderFallbackAgentTurnResult,
  previousNativeStateIntegrityKeys,
  type AgentTurnInput,
  type AgentTurnResult,
  type AgentTurnTerminalResult,
};
import {
  parseAuthoritativeAgentHistory,
  type AgentHistoryRow,
} from "./agent-history.js";
import {
  type TurnBrokerInput,
  type TurnBrokerTurnStateCheckpointReceipt,
} from "@stella/contracts/turn-credential-broker";
import {
  takeTurnBrokerHandoff,
  TurnCredentialBrokerClient,
} from "./turn-credential-broker.js";
import {
  assertCloudMountedDirectoryBoundary,
  assertToolOwnedDirectory,
  CLOUD_HOST_STATE,
  CLOUD_TOOL_PROCESS_IDENTITY,
  proveStrictCloudProcessIsolation,
} from "./cloud-process-isolation.js";
import { CLOUD_TOOL_HOME } from "@stella/contracts/cloud-tool-home";
import { cloudAgentToolContext } from "./cloud-tool-context.js";

import { markTurnStep } from "./turn-timing.js";
import { openClaudeKeeper } from "./claude-keeper-client.js";

/** As many admitted message ids as the owner settles from one receipt. */
const ADMITTED_RESULT_MAX = 200;

import {
  prepareCloudToolFilesystem,
  prepareTurnDrive,
  resolveOfficeBinPath,
  type TurnDrive,
} from "./cloud-tool-workspace.js";
export {
  prepareCloudToolFilesystem,
  resolveOfficeBinPath,
};
export { cloudGeneralToolNames };

export const CLOUD_GENERAL_PROMPT = (options: {
  body: string;
  threadId?: string;
  skills?: GeneralAgentPromptSkills;
}): string =>
  buildGeneralAgentPrompt(options.body, {
    ...(options.threadId ? { threadId: options.threadId } : {}),
    ...(options.skills ? { skills: options.skills } : {}),
  });

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

export const runAgentTurn = (
  attempt: CloudTurnAttemptPaths,
  preloadedInput?: AgentTurnInput,
): Effect.Effect<AgentTurnResult, Error> =>
  Effect.scoped(
    Effect.gen(function* () {
      const input =
        preloadedInput ??
        (yield* Effect.tryPromise({
          try: async () => {
            const raw = await readFile(attempt.input, "utf8");
            await rm(attempt.input, { force: true });
            markTurnStep("inputRead");
            return JSON.parse(raw) as AgentTurnInput;
          },
          catch: asError,
        }));
      const broker = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () =>
            new TurnCredentialBrokerClient(
              await takeTurnBrokerHandoff(input.turnBroker),
            ),
          catch: asError,
        }),
        (client) => Effect.sync(() => client.close()),
      );
      markTurnStep("brokerReady");
      if (input.role === "orchestrator") {
        return yield* Effect.promise(async () => {
          const { runOrchestratorTurn } = await import("./orchestrator-turn.js");
          return await runOrchestratorTurn({
            input,
            broker,
            inbox: attempt.inbox,
          });
        });
      }
      const promptBody = parseCloudAgentSystemPrompt(input.systemPrompt);
      if (!promptBody) {
        return {
          ok: false,
          finalText: "",
          error:
            "Stella lost this agent's instructions before it could run. Try again.",
          usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 },
          checkpointPolicy: "preserve_prior",
        };
      }
      if (input.execution.engine !== "anthropic") {
        return {
          ok: false,
          finalText: "",
          error:
            "This agent runs in its conversation, not in a container. Try again.",
          usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 },
          checkpointPolicy: "preserve_prior",
        };
      }
      const nativeExecution = input.execution;
      const claudeAccount = parseCloudClaudeAccountInput(input.claudeAccount);
      if (!claudeAccount) {
        return {
          ok: false,
          finalText: "",
          error:
            "Stella couldn't validate this agent's managed model access. Try again.",
          usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 },
          checkpointPolicy: "preserve_prior",
        };
      }
      try {
        parseAuthoritativeAgentHistory(input.history ?? []);
      } catch (error) {
        console.error(
          `authoritative agent history rejected: ${asError(error).message}`,
        );
        return {
          ok: false,
          finalText: "",
          error:
            "Stella couldn't validate this agent's conversation history. Try again.",
          usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 },
          checkpointPolicy: "preserve_prior",
        };
      }
      if (!/^[0-9a-f]{64}$/.test(input.nativeStateIntegrityKey)) {
        return {
          ok: false,
          finalText: "",
          error:
            "Stella couldn't validate this agent's native session state. Try again.",
          usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 },
          checkpointPolicy: "preserve_prior",
        };
      }
      const claudeKeeper = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const opening = openClaudeKeeper(input.threadId);
          opening.catch(() => undefined);
          return opening;
        }),
        (opening) =>
          Effect.promise(async () => {
            (await opening)?.close();
          }),
      );
      const workspaceRoot = WORLD_ROOT;
      const workspaceStateDir = toolStateDir(workspaceRoot);
      const driveWorkspace = worldDriveWorkspace(workspaceRoot);
      // The whole-Drive view answers through this turn until it ends.
      let driveViewLink: DriveViewLink | undefined;
      yield* Effect.addFinalizer(() => Effect.sync(() => driveViewLink?.close()));
      const toolHome = CLOUD_TOOL_HOME;
      const world = renewableWorldAccess(input.world, async () => {
        const response = await broker.postJson(CLOUD_WORLD_CAPABILITY_PATH, {
          turnId: input.turnId,
        } satisfies CloudWorldCapabilityRequest);
        if (!response.ok) {
          throw new Error(`the broker answered ${response.status}`);
        }
        const body = (await response.json()) as Partial<CloudWorldCapabilityResponse>;
        if (typeof body.capability !== "string" || !body.capability) {
          throw new Error("the broker returned no capability");
        }
        return body.capability;
      });
      const postJson = async (
        route: string,
        body: unknown,
      ): Promise<Response> => await broker.postJson(route, body);

      let eventChain: Promise<unknown> = Promise.resolve();
      const emitEvent = (kind: string, payload: unknown): void => {
        eventChain = eventChain
          .then(() =>
            postJson("/api/cloud/events", {
              turnId: input.turnId,
              attemptGeneration: input.attemptGeneration,
              sessionId: input.threadId,
              seq: "auto",
              kind,
              payload,
            }),
          )
          .catch((error) => {
            console.error(`event ${kind} failed: ${asError(error).message}`);
          });
      };

      // Overlap world sync and drive hydration with Claude CLI startup and MCP
      // tool registration; both finish in `beforePrompt` before the user prompt
      // is ever sent to the model.
      markTurnStep("worldPullStarted");
      const worldPullPromise: Promise<{ ok: true } | { ok: false; error: Error }> =
        pullWorldProjection({ root: workspaceRoot, access: input.world }).then(
          () => {
            markTurnStep("worldPulled");
            return { ok: true as const };
          },
          (error: unknown) => ({ ok: false as const, error: asError(error) }),
        );
      const toolFsAndDrivePromise: Promise<
        { ok: true; turnDrive: TurnDrive } | { ok: false; error: Error }
      > = (async () => {
        try {
          const prepared = await prepareTurnDrive({
            turnId: input.turnId,
            workspaceRoot,
            workspaceStateDir,
            toolHome,
            post: postJson,
          });
          driveViewLink = prepared.view.link;
          markTurnStep("driveSnapshotted");
          return { ok: true as const, turnDrive: prepared };
        } catch (error) {
          return { ok: false as const, error: asError(error) };
        }
      })();
      let workspacePreparationError: Error | undefined;
      let turnDrive: TurnDrive | undefined;
      const awaitWorkspacePreparation = async (): Promise<string | undefined> => {
        const [pulled, hydrated] = await Promise.all([
          worldPullPromise,
          toolFsAndDrivePromise,
        ]);
        if (!pulled.ok) {
          workspacePreparationError = pulled.error;
          throw pulled.error;
        }
        if (!hydrated.ok) {
          workspacePreparationError = hydrated.error;
          throw hydrated.error;
        }
        turnDrive = hydrated.turnDrive;
        return turnDrive.notice || undefined;
      };

      const cloudSystemPrompt = CLOUD_GENERAL_PROMPT({
        body: promptBody,
        threadId: input.threadId,
        ...(input.skills ? { skills: input.skills } : {}),
      });
      const turnContext = input.turnContext?.trim() ?? "";
      // Only for the tool catalog: the worker's tools run in its code keeper.
      const catalogHost = yield* Effect.acquireRelease(
        Effect.sync(() => cloudCatalogToolHost(input.conversationId)),
        (host) => Effect.promise(() => host.shutdown().catch(() => undefined)),
      );
      const { claudeToolSet, cloudToolMetadata, codeToolNames, codePrompt } =
        resolveCloudAgentToolCatalog(catalogHost);
      const context: ToolContext = cloudAgentToolContext({
        threadId: input.threadId,
        workspaceRoot,
        workspaceStateDir,
        toolHome,
        allowedToolNames: [...codeToolNames],
      });
      const turnInputs: string[] = [input.prompt];
      // This turn's inputs and messages to other agents, in order, for finding unanswered teammates.
      const turnLog: unknown[] = [{ role: "user", content: input.prompt }];
      const messenger = createCloudAgentMessenger(postJson, input.turnId, turnLog);
      // Earlier turns' transcript, newest message first.
      const earlierHistory = (): unknown[] =>
        (input.history ?? []).toReversed().flatMap((row) => {
          try {
            return [JSON.parse(row.payloadJson) as unknown];
          } catch {
            return [];
          }
        });
      let nudged = false;
      let backstop = false;
      let wakers: string[] = [];
      // The last waker lookup failed: what can wake it is unknown, so it is never done or a silent end on that.
      let wakersUnknown = false;
      let owedHelpers = false;
      let finishedAgain = false;
      const handoff = createCloudAgentHandoff({
        model: nativeExecution.model,
        atTokens: input.handoffAtTokens ?? process.env.STELLA_HANDOFF_AT_TOKENS,
      });
      const history = input.history ?? [];
      const brief = cloudAgentBrief(history, input.prompt, history[0]?.seq === 1);
      // The agent tools a cell calls (`tools.send_message(...)`, `tools.switch_to(...)`) run here, in this turn.
      const nestedSends = new Map<string, number>();
      const agentTool = async (rpc: Extract<CodeKeeperRpc, { op: "agent-tool" }>): Promise<AgentToolReply> => {
        const replyOf = (result: Awaited<ReturnType<typeof messenger.run>>): AgentToolReply =>
          result.error !== undefined
            ? { text: result.error, isError: true }
            : {
                text: typeof result.result === "string" ? result.result : JSON.stringify(result.result ?? ""),
                isError: false,
              };
        if (rpc.name === CONTEXT_HANDOFF_TOOL) return replyOf(handoff.run(rpc.args));
        if (handoff.pending()) {
          return { text: "You handed off, so nothing more runs in this context; end this turn now with no reply.", isError: true };
        }
        if (rpc.name === CLOUD_AGENT_MESSAGE_TOOL) {
          const sent = (nestedSends.get(rpc.callId) ?? 0) + 1;
          nestedSends.set(rpc.callId, sent);
          return replyOf(await messenger.run(`${rpc.callId}#${sent}`, rpc.args));
        }
        if (rpc.name === CLOUD_AGENT_MOVE_TOOL) return replyOf(await runCloudAgentMove(postJson, input.turnId, rpc.args));
        return {
          text: `${rpc.name} isn't available to a task running in Stella's cloud; ask your starter with send_message.`,
          isError: true,
        };
      };
      const keeper: CodeKeeperClient = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            attachCodeKeeper({
              threadId: input.threadId,
              conversationId: input.conversationId,
              turnId: input.turnId,
              ...(input.codeWake ? { wake: input.codeWake } : {}),
              answer: async (rpc) => {
                if (rpc.op === "post") {
                  const response = await postJson(rpc.route, rpc.body);
                  return { status: response.status, text: await response.text() } satisfies PostReply;
                }
                if (rpc.op === "remote-tool") {
                  return { text: `${rpc.name} isn't available here.`, isError: true } satisfies AgentToolReply;
                }
                return await agentTool(rpc);
              },
            }),
          catch: asError,
        }),
        (client) => Effect.sync(() => client.close()),
      );
      markTurnStep("toolHostCreated");
      const keeperStatus = async (): Promise<KeeperBackground> =>
        await keeper.status().catch(() => ({ running: [], ended: [] }));
      const executeCloudTool = async (
        toolCallId: string,
        name: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
        onUpdate?: ToolUpdateCallback,
      ): Promise<ToolResult> => {
        markTurnStep("firstToolCall");
        if (name === CONTEXT_HANDOFF_TOOL) return handoff.run(params);
        if (handoff.pending()) {
          return { error: "You handed off, so nothing more runs in this context; end this turn now with no reply." };
        }
        if (name === CLOUD_AGENT_MOVE_TOOL) {
          return await runCloudAgentMove(postJson, input.turnId, params);
        }
        if (name === CLOUD_AGENT_MESSAGE_TOOL) {
          return await messenger.run(toolCallId, params);
        }
        return await keeper.call(toolCallId, name, params, { ...context, requestId: toolCallId }, signal, onUpdate);
      };
      const claudeToolMcpHost: ClaudeCodeToolMcpHost =
        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () =>
              createClaudeCodeToolMcpHost({
                tools: cloudToolMetadata,
                identityScope: `${input.threadId}:${input.turnId}`,
                allowLegacyImagePathReopen: false,
                getActiveTurn: () => ({
                  identityScope: `${input.threadId}:${input.turnId}`,
                  executeTool: (toolCallId, toolName, args, signal, onUpdate) =>
                    executeCloudTool(
                      toolCallId,
                      toolName,
                      args,
                      signal,
                      onUpdate,
                    ),
                }),
              }),
            catch: asError,
          }),
          (host) =>
            Effect.promise(async () => {
              await host.close().catch((error) => {
                console.error(
                  `Claude MCP finalizer failed: ${asError(error).message}`,
                );
              });
            }),
        );

      markTurnStep("mcpHostReady");
      const inbox = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => openAgentInbox(attempt.inbox),
          catch: asError,
        }),
        (opened) => Effect.promise(() => opened.close().catch(() => [])),
      );

      markTurnStep("inboxOpened");
      // Receipts for messages the model took in: the owner holds each steered message until its receipt, and offers it
      // again if this attempt ends without one. Each is sent as it lands and all are confirmed before the result.
      const admitted = new Set<string>();
      const unconfirmed = new Set<string>();
      let backgroundWork: AgentBackgroundWork | undefined;
      const receipted = <T extends AgentTurnResult>(result: T): T => {
        const withAdmitted =
          admitted.size > 0 && input.resultFields?.includes("admitted") === true
            ? { ...result, admitted: [...admitted].slice(-ADMITTED_RESULT_MAX) }
            : result;
        return backgroundWork && input.resultFields?.includes("backgroundWork") === true
          ? { ...withAdmitted, backgroundWork }
          : withAdmitted;
      };
      let receipt: Promise<void> = Promise.resolve();
      const sendReceipts = (): Promise<void> => {
        receipt = receipt.then(async () => {
          const messageIds = [...unconfirmed];
          if (messageIds.length === 0) return;
          const request: CloudAgentMessageRequest = { turnId: input.turnId, admitted: messageIds };
          try {
            const response = await postJson(CLOUD_AGENT_MESSAGE_PATH, request);
            const body = (await response.json().catch(() => null)) as CloudAgentMessageResponse | null;
            if (response.ok && body?.ok) for (const id of messageIds) unconfirmed.delete(id);
          } catch (error) {
            console.error(`agent message receipt failed: ${asError(error).message}`);
          }
        });
        return receipt;
      };
      let llmCalls = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let checkpointMs = 0;
      let turnStateCheckpoint: TurnBrokerTurnStateCheckpointReceipt | undefined;
      let execution: { finalText: string; errorMessage?: string };
      let produced: AgentMessage[];
      let forceBuilderFallback = false;
      let nativeStateCheckpoint:
        | Awaited<
            ReturnType<typeof runNativeAgentTurn>
          >["nativeStateCheckpoint"]
        | undefined;
      const nativeOutcome = yield* Effect.promise(async () => {
        try {
          return {
            ok: true as const,
            value: await runNativeAgentTurn({
              profile: cloudClaudeRoleProfile({
                role: "agent",
                threadId: input.threadId,
                conversationId: input.conversationId,
                nativeTools: claudeToolSet.nativeTools,
              }),
              prompt: input.prompt,
              ...(turnContext ? { turnContext } : {}),
              systemPrompt: buildClaudeCodeNativeToolRuntimePrompt(
                withCodePrompt(cloudSystemPrompt, codePrompt),
                claudeToolSet.nativeTools,
              ),
              execution: nativeExecution,
              claudeAccount,
              claudeLogin: postJson,
              threadId: input.threadId,
              turnId: input.turnId,
              authoritativeHistoryCursor: nativeHistoryCursorFromRows(
                input.history ?? [],
              ),
              stateIntegrityKey: input.nativeStateIntegrityKey,
              previousStateIntegrityKeys: previousNativeStateIntegrityKeys(input),
              ...(input.rebuildNativeSession === true
                ? { recoveryHistory: input.history ?? [] }
                : {}),
              claudeToolHost: claudeToolMcpHost,
              onStreamEvent: (() => {
                const progress = cloudAgentProgressFromStream(emitEvent);
                // Claude's own TaskCreate / TaskUpdate / TodoWrite keep this task's step checklist.
                const steps = claudeTaskStepIngester((ops) => {
                  const request: CloudStepsRequest = { turnId: input.turnId, ops };
                  void postJson(CLOUD_ACTIVITY_PATH, request).catch(() => undefined);
                });
                return (event: Parameters<typeof progress>[0]) => {
                  progress(event);
                  steps(event);
                };
              })(),
              inbox: {
                take: async () => {
                  const taken = await inbox.take();
                  turnInputs.push(...taken.map(({ text }) => text));
                  turnLog.push(...taken.map(({ text }) => ({ role: "user", content: text })));
                  return taken;
                },
                close: async () => {
                  const late = await inbox.close();
                  turnInputs.push(...late.map(({ text }) => text));
                  turnLog.push(...late.map(({ text }) => ({ role: "user", content: text })));
                  return late;
                },
                reopen: () => inbox.reopen(),
                admit: ({ messageId }) => {
                  if (!messageId || admitted.has(messageId)) return;
                  admitted.add(messageId);
                  unconfirmed.add(messageId);
                  void sendReceipts();
                },
              },
              quietEnd: {
                done: () => messenger.report() !== undefined,
                nudge: async (live) => {
                  if (messenger.report() !== undefined || messenger.sentToStarter()) return undefined;
                  const teammates = () => unansweredTeammates([...turnLog].reverse().concat(earlierHistory()));
                  // Reminded once already: what can still wake it now decides between waiting and a silent end.
                  // Its background work (code jobs, background commands) wakes it when it ends, as on a computer.
                  const ownWork = async () => backgroundWakers(await keeperStatus());
                  const lookup = async () => {
                    const standing = await messenger.wakers(teammates());
                    const working = await ownWork();
                    wakers = [...(standing.wakers ?? []), ...working];
                    wakersUnknown = standing.wakers === undefined;
                    owedHelpers = standing.owedHelpers;
                    return { standing, working };
                  };
                  if (nudged) {
                    if (!live) await lookup();
                    return undefined;
                  }
                  if (live && !starterMessageSender(turnInputs)) return undefined;
                  const { standing, working } = await lookup();
                  // Its finished report was in, or it was reminded and still sent nothing; a reminded turn that waited on
                  // its own helpers or schedules didn't finish, so those still live mean it is waiting, not done.
                  const prior =
                    !live && !standing.startedWork && working.length === 0 && input.resultFields?.includes("finished") === true
                      ? finishedBefore([...turnLog].reverse().concat(earlierHistory()))
                      : undefined;
                  const verdict = quietEndVerdict({
                    quiet: true,
                    owesStarter: starterMessageSender(turnInputs) !== undefined,
                    nudged: false,
                    backstop: false,
                    // Already finished (its report is in) and nothing from its starter or the user this run (a teammate's
                    // note woke it). Unless this run started a helper or a schedule aimed at itself, or has background work
                    // of its own: that is a promised follow-up it waits for.
                    finished:
                      prior === "report" ||
                      (prior === "reminded" && standing.wakers !== undefined && !standing.wakers.some((waker) => !isTeammateWaker(waker))),
                    wakers: wakersUnknown ? undefined : wakers,
                    owedHelpers,
                  });
                  if (verdict.kind === "finished") {
                    finishedAgain = true;
                    return undefined;
                  }
                  if (verdict.kind !== "remind") return undefined;
                  nudged = true;
                  backstop = verdict.backstop;
                  return IDLE_STOP_NUDGE;
                },
              },
              beforePrompt: awaitWorkspacePreparation,
              handoff: {
                controller: handoff,
                ...(brief ? { task: brief } : {}),
                turn: () => turnInputs.filter((text) => text !== brief),
              },
              keeper: {
                client: claudeKeeper,
                toolCatalogHash: claudeToolMcpHost.toolCatalogHash,
              },
            }),
          };
        } catch (error) {
          return { ok: false as const, error: asError(error) };
        }
      });
      if (workspacePreparationError) {
        yield* Effect.promise(() => inbox.close().catch(() => []));
        return {
          ok: false,
          finalText: "",
          error: workspacePreparationError.message,
          usage: { inputTokens: 0, outputTokens: 0, llmCalls: 0 },
          checkpointPolicy: "preserve_prior",
        };
      }
      if (!turnDrive) {
        const [, hydrated] = yield* Effect.promise(() =>
          Promise.all([worldPullPromise, toolFsAndDrivePromise]),
        );
        if (hydrated.ok) turnDrive = hydrated.turnDrive;
      }
      if (!nativeOutcome.ok) {
        forceBuilderFallback = true;
        execution = {
          finalText: "",
          errorMessage: nativeOutcome.error.message,
        };
        produced = [];
      } else {
        const native = nativeOutcome.value;
        let readinessError: Error | undefined;
        if (!native.error) {
          readinessError = yield* Effect.promise(async () => {
            try {
              await claudeToolMcpHost.waitForClientReady(undefined, 1_000);
              return undefined;
            } catch (error) {
              return asError(error);
            }
          });
        }
        llmCalls = native.usage.llmCalls;
        inputTokens = native.usage.inputTokens;
        outputTokens = native.usage.outputTokens;
        execution = {
          finalText: native.finalText.trim(),
          ...(native.error || readinessError
            ? { errorMessage: native.error ?? readinessError!.message }
            : {}),
        };
        produced = native.messages;
        nativeStateCheckpoint = native.nativeStateCheckpoint;
      }
      // Messages still in the inbox were never given to the model: without a receipt the owner offers them again.
      yield* Effect.promise(() => inbox.close().catch(() => []));
      yield* Effect.promise(async () => {
        // A receipt that failed is retried once; one still missing makes the owner offer that message again, which
        // can repeat it but never loses it.
        await sendReceipts();
        if (unconfirmed.size > 0) await sendReceipts();
      });
      markTurnStep("worldPushStarted");
      // Files left out of the save for their size, named in the task's result so its starter sees them.
      const unsaved = new Set<string>();
      const executorBoundaryPushFailure = yield* Effect.promise(async () => {
        try {
          const pushed = await pushWorldProjection({
            root: workspaceRoot,
            access: await world.fresh(),
          });
          for (const file of pushed.notSaved ?? []) unsaved.add(file);
          return undefined;
        } catch (error) {
          return asError(error);
        } finally {
          markTurnStep("worldPushed");
        }
      });
      if (executorBoundaryPushFailure && !execution.errorMessage) {
        execution.errorMessage = executorBoundaryPushFailure.message;
      }
      if (produced.length === 0) {
        const timestamp = Date.now();
        produced = [
          {
            role: "user",
            content: [{ type: "text", text: input.prompt }],
            timestamp,
          },
          {
            role: "assistant",
            content: [
              {
                type: "text",
                text:
                  execution.finalText ||
                  execution.errorMessage ||
                  "The agent finished without a report.",
              },
            ],
            api: "stella-cloud",
            provider: input.execution.provider,
            model: input.execution.model,
            usage: {
              input: inputTokens,
              output: outputTokens,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: inputTokens + outputTokens,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
            stopReason: execution.errorMessage ? "error" : "stop",
            ...(execution.errorMessage
              ? { errorMessage: execution.errorMessage }
              : {}),
            timestamp,
          },
        ] as AgentMessage[];
      }
      const eventFailure = yield* Effect.promise(async () => {
        try {
          await eventChain;
          return undefined;
        } catch (error) {
          return asError(error);
        }
      });
      if (eventFailure && !execution.errorMessage) {
        execution.errorMessage = eventFailure.message;
      }

      const outputs = yield* Effect.promise(
        async (): Promise<{
          files: ProducedFileReport[];
          stored: Set<string>;
          notice: string;
        }> => {
          try {
            if (!turnDrive) {
              return { files: [], stored: new Set<string>(), notice: "" };
            }
            const writeBack = await writeBackDrive({
              turnId: input.turnId,
              view: turnDrive.view,
              identity: { ...CLOUD_TOOL_PROCESS_IDENTITY, home: workspaceRoot },
              linked: messenger.sent().flatMap((text) => [
                ...extractLocalFileLinkPaths(text),
                ...extractDriveLinkPaths(text).map((drivePath) =>
                  path.join(driveWorkspace.root, drivePath),
                ),
              ]),
              post: postJson,
            });
            return {
              files: writeBack.files,
              stored: new Set(writeBack.files.map((file) => file.path)),
              notice: writeBack.notice,
            };
          } catch (failure) {
            console.error(
              `drive write-back failed: ${asError(failure).message}`,
            );
            return {
              files: [],
              stored: new Set<string>(),
              notice:
                "\n\nHeads up: saving this turn's drive changes failed, so they are only in this sandbox.",
            };
          }
        },
      );
      if (outputs.files.length > 0) {
        emitEvent("output_files", {
          files: outputs.files.map((file) => ({
            ...toDriveFile(file),
            stored: outputs.stored.has(file.path),
          })),
        });
        const outputEventFailure = yield* Effect.promise(async () => {
          try {
            await eventChain;
            return undefined;
          } catch (error) {
            return asError(error);
          }
        });
        if (outputEventFailure && !execution.errorMessage) {
          execution.errorMessage = outputEventFailure.message;
        }
      }

      const historyCursor = nativeHistoryCursorFromMessages(
        input.turnId,
        produced,
      );
      const transcriptRows = produced.map((message, ordinal) => ({
        ordinal,
        role: (message as { role: string }).role,
        payloadJson: JSON.stringify(message),
      }));

      // The turn's own tools stop here; background work it started carries on in the keeper and wakes it when it ends.
      const shutdownFailures = yield* Effect.promise(async () => {
        const results = await Promise.allSettled([
          keeper.detach().then((work) => {
            // Outstanding work holds the container: still running, or ended with its wake not yet accepted.
            backgroundWork = backgroundWorkOf(work);
          }),
          claudeToolMcpHost?.close() ?? Promise.resolve(),
          world.fresh().then(async (access) => {
            const pushed = await pushWorldProjection({ root: workspaceRoot, access });
            for (const file of pushed.notSaved ?? []) unsaved.add(file);
          }),
        ]);
        return results.flatMap((result) =>
          result.status === "rejected" ? [asError(result.reason)] : [],
        );
      });

      const savedNotice = (): string => (unsaved.size > 0 ? `\n\n${notSavedNotice([...unsaved])}` : "");
      const ending = (): { finalText: string; waitingFor?: string; wakers?: string[]; finished?: true } =>
        execution.errorMessage
          ? { finalText: execution.finalText }
          : explicitEnding({
              report: messenger.report(),
              finishedAgain,
              nudged,
              backstop,
              canFinish: input.resultFields?.includes("finished") === true,
              sentToStarter: messenger.sentToStarter(),
              wakers,
              wakersUnknown,
              owedHelpers,
              lastWords: lastAssistantText(produced) || execution.finalText,
            });
      if (forceBuilderFallback || shutdownFailures.length > 0) {
        const shutdownReason = shutdownFailures[0]?.message;
        const error =
          execution.errorMessage ||
          shutdownReason ||
          "The executor could not prove that every workspace writer stopped.";
        return receipted(createBuilderFallbackAgentTurnResult({
          finalText: execution.finalText,
          notice: `${outputs.notice}${savedNotice()}`,
          error,
          usage: { inputTokens, outputTokens, llmCalls },
          historyCursor,
          messages: transcriptRows,
          ...(nativeStateCheckpoint
            ? { nativeCheckpoint: nativeStateCheckpoint }
            : {}),
        }));
      }

      {
        const checkpointStarted = performance.now();
        const checkpointAttempt = yield* Effect.promise(async () => {
          try {
            return {
              receipt: await commitTurnStateBeforeTranscript({
                historyCursor,
                ...(nativeStateCheckpoint
                  ? { nativeCheckpoint: nativeStateCheckpoint }
                  : {}),
                broker,
                appendTranscript: async () => {
                  let response = await postJson("/api/cloud/messages", {
                    conversationId: input.threadId,
                    turnId: input.turnId,
                    messages: transcriptRows,
                  });
                  if (!response.ok) {
                    response = await postJson("/api/cloud/messages", {
                      conversationId: input.threadId,
                      turnId: input.turnId,
                      messages: transcriptRows,
                    });
                  }
                  if (!response.ok) {
                    throw new Error(
                      `Thread transcript persist failed (${response.status}).`,
                    );
                  }
                },
              }),
            } as const;
          } catch (error) {
            return { error: asError(error) } as const;
          }
        });
        checkpointMs = Math.round(performance.now() - checkpointStarted);
        if ("error" in checkpointAttempt) {
          return receipted(createBuilderFallbackAgentTurnResult({
            ...ending(),
            notice: `${outputs.notice}${savedNotice()}`,
            ...(execution.errorMessage
              ? { error: execution.errorMessage }
              : {}),
            usage: { inputTokens, outputTokens, llmCalls },
            historyCursor,
            messages: transcriptRows,
            ...(nativeStateCheckpoint
              ? { nativeCheckpoint: nativeStateCheckpoint }
              : {}),
          }));
        }
        turnStateCheckpoint = checkpointAttempt.receipt;
      }

      const error = execution.errorMessage;
      const ended = ending();
      return receipted({
        ok: !error,
        finalText: `${ended.finalText}${ended.waitingFor || ended.finished ? "" : outputs.notice}${savedNotice()}`.trim(),
        ...(error ? { error } : {}),
        ...(ended.waitingFor ? { waitingFor: ended.waitingFor } : {}),
        ...(ended.waitingFor && ended.wakers?.length && ended.wakers.length <= WAKERS_MAX && input.resultFields?.includes("wakers") === true ? { wakers: ended.wakers } : {}),
        ...(!error && ended.finished ? { finished: true as const } : {}),
        usage: { inputTokens, outputTokens, llmCalls },
        checkpointMs,
        ...(turnStateCheckpoint ? { turnStateCheckpoint } : {}),
      } satisfies AgentTurnResult);
    }),
  );

export const explicitEnding = (turn: {
  report: string | undefined;
  /** It had finished before this run, and this run's quiet end owes nothing: it stays finished, with no new report. */
  finishedAgain?: boolean;
  nudged: boolean;
  /** Its one reminder came when it owed its starter nothing. */
  backstop?: boolean;
  /** The worker files a finished turn with no new report (older workers only know a silent end). */
  canFinish?: boolean;
  sentToStarter: boolean;
  wakers?: readonly string[];
  /** The last lookup of what can wake it failed. */
  wakersUnknown?: boolean;
  /** A helper of its own waits on its reply. */
  owedHelpers?: boolean;
  lastWords: string;
}): { finalText: string; waitingFor?: string; wakers?: string[]; finished?: true } => {
  if (turn.report !== undefined) return { finalText: turn.report };
  if (turn.finishedAgain) return { finalText: "", finished: true };
  // Reminded, it still sent nothing and nothing can wake it (a teammate it is waiting on can): a silent end, or done
  // when that reminder answered its starter's message. A reminder it never got (the turn ended first) leaves it waiting.
  const verdict = quietEndVerdict({
    quiet: !turn.sentToStarter,
    owesStarter: false,
    nudged: turn.nudged,
    backstop: turn.backstop ?? true,
    finished: false,
    wakers: turn.wakersUnknown ? undefined : (turn.wakers ?? []),
    owedHelpers: turn.owedHelpers === true,
  });
  if (verdict.kind === "finished" && turn.canFinish) return { finalText: "", finished: true };
  if (verdict.kind === "silent-end" || verdict.kind === "finished") return { finalText: silentEndReport(turn.lastWords) };
  const wakers = [...(turn.sentToStarter ? [STARTER_REPLY_WAKER] : []), ...(turn.wakers ?? [])];
  return { finalText: turn.lastWords, waitingFor: idleWaitingFor(wakers), wakers };
};


const lastAssistantText = (messages: readonly AgentMessage[]): string => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: string; content?: unknown };
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const text = message.content
      .map((part) => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" ? String((part as { text?: unknown }).text ?? "") : ""))
      .join("")
      .trim();
    if (text) return text;
  }
  return "";
};


