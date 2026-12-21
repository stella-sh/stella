import { publishCloudFiles } from "../publish-cloud-files.js";
import { ORCHESTRATOR_CODE_ONLY_TOOLS } from "@stella/contracts/code-nested-tools";
import type { IntegrationConnection } from "@stella/contracts/backend/integrations";
import { AgentHome } from "../agent-home.js";
import { createWorldMemory, ownerMemoryWorld } from "../world-memory.js";
import type { CloudSkillCatalogSnapshot } from "../cloud-home-store.js";
import { WORLD_ROOT, worldName } from "../workspace.js";
import { HISTORY_SQL_MAX_BYTES, historySearchOptions, runHistoryQueryWithout } from "../history-sql.js";
import {
  type CloudCodeSourceAgentTool,
  createCloudCodeAgentTool,
} from "../cloud-code-tool.js";
import { createCloudImageGenTool } from "../cloud-image-gen-tool.js";
import { createCloudMediaTools } from "../cloud-media-tools.js";
import { createCloudXTools } from "../cloud-x-tools.js";
import { createCloudWebTool } from "../cloud-web-tool.js";
import { createCloudHtmlTool } from "../cloud-html-tool.js";
import { ViewReviews } from "@stella/views/review";
import { createCloudViewTool } from "../cloud-view-tool.js";
import { createCloudViewKitTool } from "../cloud-view-kit-tool.js";
import { renderCloudViewShot } from "../cloud-view-shot.js";
import { unwrapRpc } from "../owner-store/errors.js";
import { createCloudReadTool } from "../cloud-read-tool.js";
import {
  createDriveFileSession,
  createWorldFilesWithDrive,
  runWorldToolWithDrive,
  type WorldStoreTools,
} from "../world-drive-files.js";
import { worldRelativeToolPath } from "../world/path.js";
import { createCloudScheduleTools } from "../cloud-schedule-tools.js";
import { createCloudEmailTools } from "../cloud-email-tools.js";
import { createCloudStellaUsageTool } from "../cloud-stella-usage-tool.js";
import { billingMetered } from "../billing/plans.js";
import {
  CloudConnectorDirectory,
  ownerMcpSource,
  createCloudConnectClient,
} from "../cloud-connect-client.js";
import { googleConnectorSource } from "../integrations/google.js";
import {
  type CloudConnectorConnectionOutcome,
  type CloudConnectorConnectionRequest,
  createCloudConnectorStatusTool,
} from "../cloud-connector-status-tool.js";
import { createCloudMapTool } from "../cloud-map-tool.js";
import { createCloudAskUserTool } from "../cloud-ask-user-tool.js";
import { mapsServerKey } from "../maps/google-resolve.js";
import { sleepWithAbort } from "@stella/runtime/kernel/tools/effect-runtime.js";
import { BACKFILL_BATCH_RECORDS } from "../conversation-types.js";
import { log } from "./support.js";
import type { ChatTurnRequest } from "./types.js";
import {
  CONNECT_CARD_WAIT_MS,
  CONNECT_CARD_POLL_MS,
} from "./constants.js";
import { OrchestratorPi } from "./pi.js";
import { REACT_TOOL_SPEC } from "@stella/contracts/worker-code-mode";
import {
  createSlackMemoryTool,
  isSlackConversationId,
  SLACK_CONNECTOR_SOURCE,
} from "../slack/workspace.js";
import { createSlackRepoTool } from "../slack/repo-tool.js";
import { conversationWorldName, crewScopeForConversation } from "../slack/scope.js";

const ORCHESTRATOR_MEDIA_WAIT_MS = 3.5 * 60_000;
// Time a reply keeps for answering after its code: nested calls and cells stop this long before the turn's watchdog.
const REPLY_ANSWER_RESERVE_MS = 60_000;
// A connect card stops waiting a little earlier still, so it answers with its own outcome instead of being cut off.
const CONNECT_CARD_ANSWER_MARGIN_MS = 15_000;
// How long a finished Google sign-in's connect code is left for an app on this account to redeem.
const CONNECT_CLAIM_GRACE_MS = 10_000;

export abstract class OrchestratorTools extends OrchestratorPi {
  private readonly viewReviews = new ViewReviews();

  protected async createTools(
    turn: ChatTurnRequest,
    agentHome: AgentHome,
    skillCatalog: CloudSkillCatalogSnapshot,
    memoryEnabled: boolean,
    memoryEpoch: string,
  ): Promise<{
    catalog: readonly CloudCodeSourceAgentTool[];
  }> {
    const slack = isSlackConversationId(turn.conversationId);
    const crewScope = slack
      ? await crewScopeForConversation(this.env, turn.conversationId)
      : undefined;
    const toolContext = {
      ownerId: turn.ownerId,
      ownerGeneration: turn.ownerGeneration,
      conversationId: turn.conversationId,
      ownerInternal: async (name: string, args: unknown) =>
        unwrapRpc(
          await this.ownerGate(turn.ownerId).ownerInternal({
            name,
            args,
            ownerGeneration: turn.ownerGeneration,
            ...(crewScope ? { crew: crewScope } : {}),
          }),
        ),
    };
    let turnWorld: Promise<string> | undefined;
    const turnWorldName = () =>
      (turnWorld ??= conversationWorldName(this.env, turn.ownerId, turn.conversationId, worldName));
    const worldBinding = this.env.WORLDS as typeof this.env.WORLDS | undefined;
    const world = worldBinding
      ? (() => {
          const store = async () =>
            worldBinding.getByName(await turnWorldName());
          const worldTools: WorldStoreTools = {
            tool: async (call) => await (await store()).tool(call),
            stat: async (path) => await (await store()).stat(path),
            list: async (prefix, options) =>
              await (await store()).list(prefix, options),
            readFile: async (path, options) =>
              await (await store()).readFile(path, options),
            writeFile: async (path, bytes, options) =>
              await (await store()).writeFile(path, bytes, options),
            remove: async (path, options) =>
              await (await store()).remove(path, options),
            rename: async (from, to) => await (await store()).rename(from, to),
          };
          const drive = createDriveFileSession({
            turnId: turn.turnId,
            call: toolContext.ownerInternal,
          });
          const files = createWorldFilesWithDrive(worldTools, drive);
          return {
            touchSave: async (key: string) => await (await store()).touchSave(key),
            tool: async (call: {
              name: "Read";
              arguments: Record<string, unknown>;
            }) => await runWorldToolWithDrive(call, worldTools, drive),
            stat: async (path: string) =>
              await files.stat(worldRelativeToolPath(path, WORLD_ROOT)),
            readFile: async (
              path: string,
              options?: { offset?: number; length?: number },
            ) =>
              await files.readFile(
                worldRelativeToolPath(path, WORLD_ROOT),
                options ?? {},
              ),
          };
        })()
      : undefined;
    const connectors = new CloudConnectorDirectory({
      source: {
        ...googleConnectorSource(this.env),
        connections: async () =>
          (await toolContext.ownerInternal("integrations.connections", {})) as {
            connections: IntegrationConnection[];
          },
        run: (args) => toolContext.ownerInternal("integrations.run", args),
      },
      ...(isSlackConversationId(turn.conversationId)
        ? {}
        : { mcp: ownerMcpSource(toolContext.ownerInternal) }),
    });

    if (slack) {
      const tools: CloudCodeSourceAgentTool[] = [
        createCloudWebTool({ ownerInternal: toolContext.ownerInternal }),
        createCloudImageGenTool({
          replyDeadline: () => this.replyDeadline(turn.turnId),
          ownerGeneration: turn.ownerGeneration,
          conversationId: turn.conversationId,
          turnId: turn.turnId,
          ownerInternal: toolContext.ownerInternal,
          ...(crewScope ? { driveRoot: crewScope.home } : {}),
          publishFiles: (writerKey, files) =>
            this.publishTurnFilesCard(turn.turnId, writerKey, files),
        }),
        ...createCloudMediaTools({
          replyDeadline: () => this.replyDeadline(turn.turnId),
          ownerGeneration: turn.ownerGeneration,
          conversationId: turn.conversationId,
          turnId: turn.turnId,
          ownerInternal: toolContext.ownerInternal,
          ...(crewScope ? { driveRoot: crewScope.home } : {}),
          maxWaitMs: ORCHESTRATOR_MEDIA_WAIT_MS,
          publishFiles: (writerKey, files) =>
            this.publishTurnFilesCard(turn.turnId, writerKey, files),
        }),
        createCloudHtmlTool({
          turnId: turn.turnId,
          ownerInternal: toolContext.ownerInternal,
          ...(crewScope ? { driveRoot: crewScope.home } : {}),
          publishFiles: (writerKey, files) =>
            this.publishTurnFilesCard(turn.turnId, writerKey, files),
        }),
        createCloudMapTool({
          apiKey: mapsServerKey(this.env),
          ownerInternal: toolContext.ownerInternal,
        }),
        createCloudReadTool({
          ...(this.env.IMAGES ? { images: this.env.IMAGES } : {}),
          ...(agentHome.available
            ? { skills: { home: agentHome.cloudStore(), snapshot: skillCatalog } }
            : {}),
          ...(world ? { world } : {}),
        }),
        createSlackMemoryTool({
          turnId: turn.turnId,
          ownerInternal: toolContext.ownerInternal,
          context: () => this.slack().workspace(),
        }),
        createSlackRepoTool({
          env: this.env as unknown as Cloudflare.Env,
          conversationId: turn.conversationId,
          context: () => this.slack().workspace(),
        }),
      ];
      const codeTool = await createCloudCodeAgentTool({
        loader: this.env.LOADER,
        tools,
        executionScope: `${turn.ownerGeneration}:${turn.conversationId}:${turn.turnId}`,
        connect: createCloudConnectClient(
          new CloudConnectorDirectory({ source: SLACK_CONNECTOR_SOURCE }),
        ),
        history: this.historyClient(),
        deadline: () => this.replyDeadline(turn.turnId),
        log: (event, fields) => log("info", event, { turnId: turn.turnId, ...fields }),
      });
      return { catalog: [codeTool, ...tools] };
    }

    const tools: CloudCodeSourceAgentTool[] = [
      createCloudWebTool({ ownerInternal: toolContext.ownerInternal }),
      createCloudImageGenTool({
          replyDeadline: () => this.replyDeadline(turn.turnId),
        ownerGeneration: turn.ownerGeneration,
        conversationId: turn.conversationId,
        turnId: turn.turnId,
        ownerInternal: toolContext.ownerInternal,
        publishFiles: (writerKey, files) =>
          this.publishTurnFilesCard(turn.turnId, writerKey, files),
      }),
      ...createCloudMediaTools({
          replyDeadline: () => this.replyDeadline(turn.turnId),
        ownerGeneration: turn.ownerGeneration,
        conversationId: turn.conversationId,
        turnId: turn.turnId,
        ownerInternal: toolContext.ownerInternal,
        maxWaitMs: ORCHESTRATOR_MEDIA_WAIT_MS,
        publishFiles: (writerKey, files) =>
          this.publishTurnFilesCard(turn.turnId, writerKey, files),
      }),
      ...createCloudXTools(toolContext.ownerInternal),
      createCloudViewTool({
        reviews: this.viewReviews,
        publishLinks: (paths) => publishCloudFiles(this.env, turn, "", paths).catch(() => undefined),
        turnId: turn.turnId,
        conversationId: turn.conversationId,
        ownerInternal: toolContext.ownerInternal,
        shoot: (view) => renderCloudViewShot(this.env, turn.ownerId, view),
      }),
      createCloudViewKitTool(),
      createCloudMapTool({
        apiKey: mapsServerKey(this.env),
        ownerInternal: toolContext.ownerInternal,
      }),
      createCloudAskUserTool({
        replyDeadline: () => this.replyDeadline(turn.turnId),
        conversationId: turn.conversationId,
        ownerInternal: toolContext.ownerInternal,
      }),
      createCloudReadTool({
        ...(this.env.IMAGES ? { images: this.env.IMAGES } : {}),
        ...(agentHome.available
          ? { skills: { home: agentHome.cloudStore(), snapshot: skillCatalog } }
          : {}),
        ...(world ? { world } : {}),
      }),
      ...createCloudScheduleTools(toolContext),
      ...createCloudEmailTools(toolContext),
      ...(billingMetered(this.env as unknown as Cloudflare.Env) ? [createCloudStellaUsageTool(toolContext)] : []),
      createCloudConnectorStatusTool({
        directory: connectors,
        finishConnect: async (connectCode) =>
          (await toolContext.ownerInternal("integrations.finishConnect", { connectCode })) as {
            email: string;
          },
        requestConnection: (request, signal) =>
          this.requestCloudConnectorConnection(
            turn,
            toolContext.ownerInternal,
            request,
            signal,
          ),
      }),
    ];
    const orchestratorTools = tools.map((tool) =>
      ORCHESTRATOR_CODE_ONLY_TOOLS.has(tool.name) && !tool.demoted ? { ...tool, demoted: {} } : tool,
    );
    const memory =
      memoryEnabled && worldBinding
        ? createWorldMemory(
            () => ownerMemoryWorld(worldBinding, turn.ownerId),
            agentHome.memoryEpochFence(),
            memoryEpoch,
            async () => {
              this.worldMemoryKnownEmpty = false;
              await this.ownerGate(turn.ownerId)
                .markWorldMemoryWritten()
                .catch(() => undefined);
            },
          )
        : undefined;
    const codeTool = await createCloudCodeAgentTool({
      loader: this.env.LOADER,
      tools: orchestratorTools,
      executionScope: `${turn.ownerGeneration}:${turn.conversationId}:${turn.turnId}`,
      connect: createCloudConnectClient(connectors),
      ...(memory ? { memory } : {}),
      history: memoryEnabled ? this.historyClient() : this.tasksHistoryClient(),
      agentTools: [REACT_TOOL_SPEC],
      bridgeScope: this.ctx.id.toString(),
      deadline: () => this.replyDeadline(turn.turnId),
      log: (event, fields) => log("info", event, { turnId: turn.turnId, ...fields }),
    });
    return { catalog: [codeTool, ...orchestratorTools] };
  }

  /** When this turn's reply has to be answering, or undefined when it isn't the running turn. */
  private async replyDeadline(turnId: string): Promise<number | undefined> {
    const phase = await this.turnPhase();
    return phase?.s === "running" && phase.turnId === turnId
      ? phase.watchdogAt - REPLY_ANSWER_RESERVE_MS
      : undefined;
  }

  private tasksHistoryClient() {
    const off = () => {
      throw new Error("Memory is off, so history reads only the threads of your tasks (history.threads() lists them).");
    };
    return {
      thread: async (args: Record<string, unknown>) =>
        await (await this.openPiRuntime(this.piGatewayOrigin())).threadHistory(undefined, args, { agentsOnly: true }),
      search: async () => off(),
      sql: () => off(),
      read: async () => off(),
    };
  }

  private historyClient() {
    return {
      thread: async (args: Record<string, unknown>) =>
        await (await this.openPiRuntime(this.piGatewayOrigin())).threadHistory(undefined, args),
      search: async (text: string, options: unknown) => {
        await this.archive.reindexArchivedSearch();
        return this.journal.searchTranscript(text, historySearchOptions(options));
      },
      sql: (query: string, params: readonly SqlStorageValue[]) =>
        runHistoryQueryWithout(
          this.ctx.storage,
          this.journal.removedSpans(),
          query,
          params,
          HISTORY_SQL_MAX_BYTES,
        ),
      read: async (fromSeq: number, toSeq: number) => {
        const head = this.journal.meta().next_seq - 1;
        const at = (seq: number) => (seq < 0 ? Math.max(0, head + 1 + seq) : seq);
        return this.journal.withoutRemoved(
          await this.archive.readRange(Math.max(0, at(fromSeq)), at(toSeq), BACKFILL_BATCH_RECORDS),
        );
      },
    };
  }

  protected async requestCloudConnectorConnection(
    turn: ChatTurnRequest,
    ownerInternal: (name: string, args: unknown) => Promise<unknown>,
    request: CloudConnectorConnectionRequest,
    signal?: AbortSignal,
  ): Promise<CloudConnectorConnectionOutcome> {
    const post = async (
      body: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const { action, ...args } = body;
      const card =
        action === "create"
          ? await ownerInternal("connect.request", {
              conversationId: turn.conversationId,
              turnId: turn.turnId,
              ...args,
            })
          : await ownerInternal(
              action === "cancel" ? "connect.cancel" : "connect.poll",
              args,
            );
      return { request: card ?? {} };
    };
    const readRequest = (payload: Record<string, unknown>) => {
      const record =
        payload.request && typeof payload.request === "object"
          ? (payload.request as Record<string, unknown>)
          : payload;
      return {
        requestId: typeof record.requestId === "string" ? record.requestId : "",
        state: typeof record.state === "string" ? record.state : "",
        expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : 0,
        signedIn: typeof record.signedInAt === "number",
      };
    };
    let created: ReturnType<typeof readRequest>;
    try {
      created = readRequest(
        await post({
          action: "create",
          integrationId: request.id,
          name: request.name,
          ...(request.description ? { description: request.description } : {}),
          ...(request.iconUrl ? { iconUrl: request.iconUrl } : {}),
          ...(request.category ? { category: request.category } : {}),
          ...(request.reason ? { reason: request.reason } : {}),
          ...(request.addAccount ? { addAccount: true } : {}),
        }),
      );
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : "unsupported",
      };
    }
    if (!created.requestId) return { ok: false, reason: "unsupported" };
    const replyDeadline = await this.replyDeadline(turn.turnId).catch(() => undefined);
    const deadline = Math.min(
      created.expiresAt || Number.MAX_SAFE_INTEGER,
      Date.now() + CONNECT_CARD_WAIT_MS,
      replyDeadline === undefined ? Number.MAX_SAFE_INTEGER : replyDeadline - CONNECT_CARD_ANSWER_MARGIN_MS,
    );
    let lastState = created.state;
    // Once Google sign-in has finished, an app on this account (the desktop) redeems its code within moments.
    let claimGraceUntil: number | undefined;
    const cancel = async () => {
      await post({ action: "cancel", requestId: created.requestId }).catch(
        () => undefined,
      );
    };
    while (true) {
      if (signal?.aborted) {
        await cancel();
        return { ok: false, reason: "cancelled" };
      }
      let state: string;
      let signedIn = false;
      try {
        const polled = readRequest(
          await post({ action: "poll", requestId: created.requestId }),
        );
        state = polled.state;
        signedIn = polled.signedIn;
      } catch {
        state = "";
      }
      if (state) lastState = state;
      if (state === "connected") return { ok: true, status: "connected" };
      if (state === "declined") return { ok: false, reason: "declined" };
      if (state === "canceled") return { ok: false, reason: "cancelled" };
      if (signedIn) claimGraceUntil ??= Date.now() + CONNECT_CLAIM_GRACE_MS;
      if (claimGraceUntil !== undefined && Date.now() >= claimGraceUntil) {
        await cancel();
        // Signed in, but the code on the landing page wasn't redeemed: only the user can bring it here now.
        return { ok: false, reason: "unclaimed" };
      }
      if (state === "expired" || Date.now() >= deadline) {
        await cancel();
        // Past the card, Google sign-in ends on a page whose connect code only a Stella app or this chat can
        // redeem, and this chat can't read it while the card holds the reply.
        return { ok: false, reason: lastState === "connecting" ? "unfinished" : "timeout" };
      }
      await sleepWithAbort(
        CONNECT_CARD_POLL_MS,
        signal,
        () => new Error("Connect card wait aborted."),
      ).catch(() => undefined);
    }
  }
}
