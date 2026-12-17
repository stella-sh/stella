import { TURN_BROKER_HEADERS } from "@stella/contracts/turn-credential-broker";
import { helperHostName, sameHost, isHelperHostName, type HelperHost } from "./helper-host-name.js";
import { HelperDirectory } from "./helper-directory.js";
import { DurableObject } from "cloudflare:workers";
import type { CloudTurnStartRequest } from "@stella/contracts/turn-plane/turn-start";
import type {
  AdmittedCloudChat,
  CloudChatPreparation,
} from "./cloud-chat-admission.js";
import type {
  CloudAgentAttemptProbe,
  CloudAgentAttemptState,
  PiHarnessAgentControl,
  PiHarnessAgentControlResult,
  PiThreadStop,
  PiThreadStopResult,
  PiThreadStart,
  PiThreadSteer,
  PiThreadSteerResult,
} from "./cloud-agent-dispatch.js";
import type { OwnerModelGrantFreezeRequest } from "./owner-model-grants.js";
import type { TaskHelperToolRequest, TaskHelperToolResult } from "./orchestrator/task-helpers.js";
import type { SessionRevocations } from "./session-revocation.js";
import type { Env } from "./build-session/shared/env.js";

export class OrchestratorSession extends DurableObject<Env> {
  private readonly helpers = new HelperDirectory(this.ctx, this.env.ORCHESTRATOR_SESSIONS);

  async freezeHostedGrants(args: OwnerModelGrantFreezeRequest): Promise<void> {
    const host = this.helpers.binding;
    if (!host) return; // A retired isolate cannot still have an in-memory grant.
    if (helperHostName(host) !== args.conversationId) throw new Error("Incorrect helper host.");
    this.helpers.check(host, args);
    if (this.implementation) await (await this.implementation).freezeOwnerModelGrants(args);
  }

  async probeHostedRun(host: HelperHost, input: CloudAgentAttemptProbe): Promise<CloudAgentAttemptState> {
    this.helpers.check(host, input, input.threadId);
    return await (await this.loadImplementation()).harnessAgentAttemptState(input);
  }

  async controlHostedRun(host: HelperHost, input: PiHarnessAgentControl): Promise<PiHarnessAgentControlResult> {
    this.helpers.check(host, input, input.threadId);
    return await (await this.loadImplementation()).controlPiHarnessAgent(input);
  }

  async scrubHostedThreads(host: HelperHost, body: Record<string, unknown>): Promise<boolean> {
    if (!this.helpers.binding) return true;
    this.helpers.check(host, host);
    const response = await (await this.loadImplementation()).fetch(
      new Request("https://session/erase-agent-threads", { method: "POST", body: JSON.stringify(body) }),
    );
    return response.ok && (await response.json<{done?: boolean}>()).done === true;
  }

  async confirmHelperHost(host: HelperHost, threadId?: string): Promise<boolean> {
    return this.helpers.confirms(host, threadId);
  }

  async startNestedHelper(source: HelperHost, input: PiThreadStart): Promise<void> {
    if (input.ownerId !== source.ownerId || input.ownerGeneration !== source.ownerGeneration ||
      input.conversationId !== source.conversationId || !this.helpers.confirms(source)) throw new Error("Unknown helper source.");
    await this.startPiThread(input);
  }

  async receiveHelperStart(host: HelperHost, input: PiThreadStart): Promise<void> {
    await this.helpers.receive(host, input);
  }

  async steerHostedHelper(host: HelperHost, input: PiThreadSteer): Promise<PiThreadSteerResult> {
    this.helpers.check(host, input, input.threadId);
    return await (await this.loadImplementation()).steerPiThread(input);
  }

  async stopHostedHelper(host: HelperHost, input: PiThreadStop): Promise<PiThreadStopResult> {
    this.helpers.check(host, input, input.threadId);
    return await (await this.loadImplementation()).stopPiThread(input);
  }

  async probeHostedHelper(host: HelperHost, input: CloudAgentAttemptProbe): Promise<CloudAgentAttemptState> {
    this.helpers.check(host, input, input.threadId);
    return await (await this.loadImplementation()).piThreadAttemptState(input);
  }

  async claimHelperPermit(host: HelperHost, id: string): Promise<boolean> {
    return await (await this.loadImplementation()).helperPermits.claim({ host, id });
  }

  async returnHelperPermit(host: HelperHost, id: string): Promise<void> {
    await (await this.loadImplementation()).helperPermits.release({ host, id });
  }

  async offerHelperPermit(host: HelperHost, id: string): Promise<boolean> {
    if (!this.implementation) return false; // the old holder died with its isolate
    this.helpers.check(host, host);
    return (await this.implementation).helperPermits.grant(id);
  }

  async readHostedHistory(host: HelperHost, threadId: string, args: Record<string, unknown>): Promise<unknown> {
    this.helpers.check(host, host, threadId);
    return await (await this.loadImplementation()).readHostedHistory(threadId, { ...args, thread: threadId });
  }

  async eraseHelperHost(host: HelperHost): Promise<boolean> {
    if (!this.ctx.id.equals(this.env.ORCHESTRATOR_SESSIONS.idFromName(helperHostName(host)))) return false;
    const binding = this.helpers.binding;
    if (!binding) {
      // A delivery may have been waiting at the enrollment gate. Never leave
      // storage behind on an orphaned (already unbound) helper address.
      await this.ctx.blockConcurrencyWhile(async () => {
        if (this.helpers.binding) return;
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
      });
      return !this.helpers.binding;
    }
    if (!sameHost(host, binding)) return false;
    this.helpers.seal();
    const done = await (await this.loadImplementation()).eraseBoundHost();
    if (done) this.implementation = undefined;
    return done;
  }

  private implementation?: Promise<
    import("./orchestrator-session-object.js").OrchestratorSessionObject
  >;

  private loadImplementation(): Promise<
    import("./orchestrator-session-object.js").OrchestratorSessionObject
  > {
    if (!this.implementation) {
      this.implementation = import("./orchestrator-session-object.js")
        .then(async ({ OrchestratorSessionObject }) => {
          const implementation = new OrchestratorSessionObject(
            this.ctx,
            this.env,
          );
          await implementation.ready();
          return implementation;
        })
        .catch((error: unknown) => {
          this.implementation = undefined;
          throw error;
        });
    }
    return this.implementation;
  }

  async fetch(request: Request): Promise<Response> {
    const host = this.helpers.binding;
    if (host || isHelperHostName(this.ctx.id.name ?? "")) {
      const path = new URL(request.url).pathname;
      if (!host) return new Response(null, { status: 404 });
      if (path === "/pi-turn-broker") {
        const turn = request.headers.get(TURN_BROKER_HEADERS.turnId);
        if (this.helpers.closed || !turn?.startsWith(`pi:h:${host.incarnation}:${host.serial}:`) ||
          request.headers.get(TURN_BROKER_HEADERS.ownerId) !== host.ownerId ||
          request.headers.get(TURN_BROKER_HEADERS.ownerGeneration) !== host.ownerGeneration) {
          return new Response(null, { status: 401 });
        }
      } else if (path !== "/owner-purge-cancel") return new Response(null, { status: 404 });
    }
    return await (await this.loadImplementation()).fetch(request);
  }

  async alarm(): Promise<void> {
    if (isHelperHostName(this.ctx.id.name ?? "") && !this.helpers.binding) return;
    await (await this.loadImplementation()).alarm();
  }

  async prepareCloudChatReader(): Promise<string> {
    return await (await this.loadImplementation()).prepareCloudChatReader();
  }

  async startAdmittedChat(
    start: CloudTurnStartRequest,
    authority: AdmittedCloudChat,
    preparation: CloudChatPreparation,
  ): Promise<Response> {
    return await (
      await this.loadImplementation()
    ).startAdmittedChat(start, authority, preparation);
  }

  async freezeOwnerModelGrants(
    args: OwnerModelGrantFreezeRequest,
  ): Promise<{ frozen: true }> {
    return await (await this.loadImplementation()).freezeOwnerModelGrants(args);
  }

  async closeRevokedSockets(revocations: SessionRevocations): Promise<{ closed: number; open: number }> {
    return (await this.loadImplementation()).closeRevokedSockets(revocations);
  }

  async startPiThread(input: PiThreadStart): Promise<void> {
    await (await this.loadImplementation()).startPiThread(input);
  }

  async taskHelperTool(input: TaskHelperToolRequest): Promise<TaskHelperToolResult> {
    return await (await this.loadImplementation()).taskHelperTool(input);
  }

  async steerPiThread(input: PiThreadSteer): Promise<PiThreadSteerResult> {
    return await (await this.loadImplementation()).steerPiThread(input);
  }

  async stopPiThread(input: PiThreadStop): Promise<PiThreadStopResult> {
    return await (await this.loadImplementation()).stopPiThread(input);
  }

  async piThreadAttemptState(input: CloudAgentAttemptProbe): Promise<CloudAgentAttemptState> {
    return await (await this.loadImplementation()).piThreadAttemptState(input);
  }

  async harnessAgentAttemptState(input: CloudAgentAttemptProbe): Promise<CloudAgentAttemptState> {
    return await (await this.loadImplementation()).harnessAgentAttemptState(input);
  }

  async controlPiHarnessAgent(
    input: PiHarnessAgentControl,
  ): Promise<PiHarnessAgentControlResult> {
    return await (await this.loadImplementation()).controlPiHarnessAgent(input);
  }

  async queryHistory(ownerId: string, request: unknown): Promise<unknown> {
    return await (await this.loadImplementation()).queryHistory(ownerId, request);
  }

  async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    await (await this.loadImplementation()).webSocketMessage(ws, message);
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void> {
    await (
      await this.loadImplementation()
    ).webSocketClose(ws, code, reason, wasClean);
  }

  async restartForVerification(): Promise<{ restartScheduled: true }> {
    this.ctx.waitUntil(
      scheduler.wait(50).then(() => {
        this.ctx.abort("dev verification restart");
      }),
    );
    return { restartScheduled: true };
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    await (await this.loadImplementation()).webSocketError(ws, error);
  }
}
