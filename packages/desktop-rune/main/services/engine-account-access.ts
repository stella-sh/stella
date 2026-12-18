import { randomUUID } from "node:crypto";
import type { BackendClient, TokenProvider } from "@stella/contracts/backend/client";
import {
  leaseBackendClient,
  type BackendClientLease,
} from "@stella/contracts/backend/shared-client";
import type {
  ClaudeLocalLogin,
  EngineCalls,
  EngineSettings,
} from "@stella/contracts/backend/engines";
import { callRuntimeAppService } from "./runtime-app-services.js";

export type EngineAccountAccessOptions = {
  getBackendUrl: () => string | null;
  getAuthToken: TokenProvider;
};

export const tokenSubject = (token: string | null): string | null => {
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      sub?: unknown;
    };
    return typeof claims.sub === "string" ? claims.sub : null;
  } catch {
    return null;
  }
};

export class EngineAccountAccess {
  private client: { baseUrl: string; lease: BackendClientLease } | null = null;
  private unwatch: (() => void) | null = null;
  private current: EngineSettings | null = null;
  private subject: string | null = null;
  private chatGptConnect: AbortController | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: EngineAccountAccessOptions) {}

  noteAuthToken(token: string | null): void {
    const next = tokenSubject(token);
    if (next === this.subject) return;
    this.subject = next;
    this.chatGptConnect?.abort();
    this.applySettings(null);
    this.client?.lease.noteAuthToken(token);
    if (next) this.ensureWatch();
  }

  isSignedIn(): boolean {
    return this.subject !== null;
  }

  settings(): EngineSettings | null {
    if (this.subject) this.ensureWatch();
    return this.current;
  }

  onSettingsChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async reportClaudeLogins(args: {
    deviceId: string;
    deviceName?: string;
    logins: ClaudeLocalLogin[];
    cliInstalled?: boolean;
  }): Promise<void> {
    const client = this.ensureClient();
    if (!client || !this.subject) throw new Error("Sign in to Stella first.");
    await client.call("engines.reportClaudeLogins", args);
  }

  async reportPlanReadings(args: EngineCalls["engines.reportPlanReadings"]["args"]): Promise<void> {
    const client = this.ensureClient();
    if (!client || !this.subject) return;
    await client.call("engines.reportPlanReadings", args);
  }

  chatGptRegistration(clientId: string): { email?: string; name?: string } | null {
    const row = this.settings()?.chatGptRegistrations?.find((entry) => entry.clientId === clientId);
    if (!row) return null;
    return {
      ...(row.email ? { email: row.email } : {}),
      ...(row.name ? { name: row.name } : {}),
    };
  }

  async shareChatGptRegistration(args: {
    clientId: string;
    email?: string;
    name?: string;
  }): Promise<void> {
    const client = this.ensureClient();
    if (!client || !this.subject) return;
    try {
      await client.call("engines.shareChatGptRegistration", {
        clientId: args.clientId,
        ...(args.email ? { email: args.email } : {}),
        ...(args.name ? { name: args.name } : {}),
      });
    } catch (error) {
      console.warn(
        `[engines] sharing the ChatGPT registration failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  async connectChatGptCloud(
    openUrl: (url: string) => void,
    options: { accountId?: string; clientId?: string; enablePlanUsage?: boolean } = {},
  ): Promise<{ accountId: string; planUsage: boolean }> {
    this.chatGptConnect?.abort();
    const controller = new AbortController();
    this.chatGptConnect = controller;
    const client = this.ensureClient();
    if (!client || !this.subject) throw new Error("Sign in to Stella first.");
    const listenerId = randomUUID();
    const closeListener = () =>
      void callRuntimeAppService("closeChatGptCallbackListener", { listenerId }).catch(
        () => undefined,
      );
    const listener = await callRuntimeAppService<{ port: number; redirectUri: string }>(
      "openChatGptCallbackListener",
      { listenerId },
    );
    controller.signal.addEventListener("abort", closeListener, { once: true });
    if (controller.signal.aborted) closeListener();
    let connectId: string | null = null;
    try {
      const started = await client.call("engines.startConnect", {
        provider: "chatgpt",
        redirectPort: listener.port,
        ...(options.accountId ? { accountId: options.accountId } : {}),
        ...(options.clientId ? { clientId: options.clientId } : {}),
        ...(options.enablePlanUsage ? { enablePlanUsage: true } : {}),
      });
      connectId = started.connectId;
      const state = new URL(started.authorizeUrl).searchParams.get("state");
      if (!state || started.redirectUri !== listener.redirectUri) {
        throw new Error("ChatGPT sign-in couldn't start. Try again.");
      }
      openUrl(started.authorizeUrl);
      const callbackUrl = await callRuntimeAppService<string>("waitForChatGptCallback", {
        listenerId,
        state,
      });
      const result = await client.call("engines.finishConnect", {
        connectId,
        pastedInput: callbackUrl,
      });
      connectId = null;
      return result;
    } finally {
      controller.signal.removeEventListener("abort", closeListener);
      closeListener();
      const unfinished = connectId;
      if (unfinished) {
        client.call("engines.cancelConnect", { connectId: unfinished }).catch(() => undefined);
      }
      if (this.chatGptConnect === controller) this.chatGptConnect = null;
    }
  }

  cancelChatGptCloudConnect(): boolean {
    const current = this.chatGptConnect;
    current?.abort();
    return Boolean(current);
  }

  dispose(): void {
    this.chatGptConnect?.abort();
    this.unwatch?.();
    this.unwatch = null;
    this.client?.lease.release();
    this.client = null;
    this.listeners.clear();
  }

  private ensureClient(): BackendClient | null {
    const baseUrl = this.options.getBackendUrl();
    if (!baseUrl) return null;
    if (this.client?.baseUrl === baseUrl) return this.client.lease.client;
    this.unwatch?.();
    this.unwatch = null;
    this.client?.lease.release();
    this.client = {
      baseUrl,
      lease: leaseBackendClient({
        baseUrl,
        getToken: this.options.getAuthToken,
      }),
    };
    return this.client.lease.client;
  }

  private ensureWatch(): void {
    const client = this.ensureClient();
    if (!client || this.unwatch) return;
    this.unwatch = client.watch(
      "engines.get",
      {},
      (value) => this.applySettings(value),
      () => this.applySettings(null),
    );
  }

  private applySettings(settings: EngineSettings | null): void {
    if (settings === null && this.current === null) return;
    this.current = settings;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        console.warn("[engines] settings listener failed:", error);
      }
    }
  }
}
