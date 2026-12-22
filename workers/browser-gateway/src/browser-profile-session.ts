import { DurableObject } from "cloudflare:workers";
import type { BrowserBackend } from "./browser-provider.js";
import { CloudflarePlaywrightProvider } from "./cloudflare-playwright-provider.js";
import {
  CloudflareDeviceCodeFixtureClient,
  type DeviceCodeFixtureClient,
} from "./device-code-fixture-client.js";
import { GatewayError, publicErrorResponse, safeErrorCode } from "./errors.js";
import {
  BrowserProfileSessionCore,
  type BrowserGatewayEnv,
} from "./profile-session-core.js";
import { SqliteProfileStore, type ProfileStore } from "./profile-store.js";
import {
  jsonNoStore,
  parseInteraction,
  parseOwnerPurge,
  parseProfileReset,
  parseTurnCommand,
} from "./protocol.js";
import { readJsonBody } from "./request-body.js";
import { suspensionAlarmDeadline } from "./suspension-alarm.js";
import { BrowserSessionMeter, type BrowserBilling } from "./browser-meter.js";

type Dependencies = Readonly<{
  store?: ProfileStore;
  browser?: BrowserBackend;
  now?: () => number;
  randomUuid?: () => string;
  deviceCodeFixture?: DeviceCodeFixtureClient;
}>;

const boundedConfigInteger = (
  value: string,
  minimum: number,
  maximum: number,
): number => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new GatewayError("internal_error", 500);
  }
  return parsed;
};

const AGENT_IDLE_TIMEOUT_MS = 90_000;

export class BrowserProfileSession extends DurableObject<BrowserGatewayEnv> {
  private readonly core: BrowserProfileSessionCore;
  private readonly meter: BrowserSessionMeter;
  private readonly durableState: DurableObjectState;
  private readonly now: () => number;
  private knownAlarmAt: number | null | undefined = undefined;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    ctx: DurableObjectState,
    env: BrowserGatewayEnv,
    dependencies: Dependencies = {},
  ) {
    super(ctx, env);
    this.durableState = ctx;
    this.now = dependencies.now ?? Date.now;
    const store = dependencies.store ?? new SqliteProfileStore(ctx.storage);
    const keepAliveMs = boundedConfigInteger(env.BROWSER_KEEP_ALIVE_MS, 10_000, 600_000);
    const agentIdleTimeoutMs = Math.min(keepAliveMs, AGENT_IDLE_TIMEOUT_MS);
    const browser =
      dependencies.browser ?? new CloudflarePlaywrightProvider(env.BROWSER, keepAliveMs);
    this.meter = new BrowserSessionMeter(
      ctx.storage.sql,
      env.COMPUTE_BILLING as unknown as BrowserBilling | undefined,
      env.BROWSER,
      keepAliveMs,
      () => this.syncAlarm(),
      this.now,
    );
    if (
      (env.DEVICE_CODE_FIXTURE === undefined) !==
      (env.DEVICE_CODE_FIXTURE_ORIGIN === undefined)
    ) {
      throw new GatewayError("internal_error", 500);
    }
    const deviceCodeFixture =
      dependencies.deviceCodeFixture ??
      (env.DEVICE_CODE_FIXTURE && env.DEVICE_CODE_FIXTURE_ORIGIN
        ? new CloudflareDeviceCodeFixtureClient(
            env.DEVICE_CODE_FIXTURE,
            env.DEVICE_CODE_FIXTURE_ORIGIN,
            this.now,
          )
        : undefined);
    this.core = new BrowserProfileSessionCore({
      store,
      browser,
      bucket: env.BROWSER_PROFILES,
      kekV1: env.BROWSER_PROFILE_KEK_V1,
      liveViewTtlMs: boundedConfigInteger(
        env.BROWSER_LIVE_VIEW_TTL_MS,
        10_000,
        3_600_000,
      ),
      handoffTimeoutMs: boundedConfigInteger(
        env.BROWSER_HANDOFF_TIMEOUT_MS,
        60_000,
        30 * 60_000,
      ),
      keepAliveMs,
      agentIdleTimeoutMs,
      ...(deviceCodeFixture ? { deviceCodeFixture } : {}),
      meter: this.meter,
      now: this.now,
      ...(dependencies.randomUuid
        ? { randomUuid: dependencies.randomUuid }
        : {}),
    });
  }

  private async syncAlarm(
    options: Readonly<{ forceExact?: boolean; extraDeadline?: number }> = {},
  ): Promise<void> {
    let due: number | null = null;
    const consider = (ts: number | null | undefined): void => {
      if (ts === null || ts === undefined) return;
      if (due === null || ts < due) due = ts;
    };
    consider(this.core.nextAlarmAt());
    consider(this.meter.nextDue());
    consider(options.extraDeadline);
    if (this.knownAlarmAt === undefined) {
      this.knownAlarmAt = await this.durableState.storage.getAlarm();
    }
    if (due === null) {
      if (this.knownAlarmAt !== null) {
        await this.durableState.storage.deleteAlarm();
        this.knownAlarmAt = null;
      }
      return;
    }
    if (
      this.knownAlarmAt === null ||
      due < this.knownAlarmAt ||
      (options.forceExact && this.knownAlarmAt !== due)
    ) {
      await this.durableState.storage.setAlarm(due);
      this.knownAlarmAt = due;
    }
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async fetch(request: Request): Promise<Response> {
    return this.exclusive(async () => {
      const path = new URL(request.url).pathname;
      let body: unknown;
      try {
        body = await readJsonBody(request);
        if (path === "/internal/turn/command") {
          const envelope = parseTurnCommand(body);
          this.meter.forOwner(envelope.authority.ownerId);
          let expiresAt: number | undefined;
          try {
            const result = await this.core.turn(envelope);
            expiresAt = suspensionAlarmDeadline(result);
            return jsonNoStore(result);
          } catch (error) {
            const safe =
              error instanceof GatewayError
                ? error
                : new GatewayError("internal_error", 500);
            return jsonNoStore({
              schemaVersion: 1,
              outcome: "failed",
              requestId: envelope.command.requestId,
              code: safe.code,
              message: safe.message,
              ...((safe.code === "secret_refused" || safe.code === "verification_failed") && safe.detail
                ? { detail: safe.detail }
                : {}),
              ...(safe.code === "browser_unavailable"
                ? { outcomeUnknown: true }
                : {}),
            });
          } finally {
            const sessionId = this.core.currentSessionId();
            this.meter.used(sessionId);
            await this.meter.flushClosed().catch(() => undefined);
            await this.syncAlarm({
              ...(expiresAt !== undefined ? { extraDeadline: expiresAt } : {}),
              forceExact: sessionId === undefined || expiresAt !== undefined,
            });
          }
        }
        if (path === "/internal/interactions/status") {
          return jsonNoStore(
            await this.core.interactionStatus(parseInteraction(body)),
          );
        }
        if (path === "/internal/interactions/live-view") {
          const envelope = parseInteraction(body, { allowViewport: true });
          this.meter.forOwner(envelope.authority.ownerId);
          try {
            return jsonNoStore(await this.core.liveView(envelope));
          } finally {
            this.meter.used(this.core.currentSessionId());
            await this.syncAlarm();
          }
        }
        if (path === "/internal/interactions/session-transfer-capability") {
          return jsonNoStore(
            await this.core.sessionTransferCapability(parseInteraction(body)),
          );
        }
        if (path === "/internal/interactions/session-transfer") {
          const envelope = parseInteraction(body, {
            requireSessionTransfer: true,
          });
          this.meter.forOwner(envelope.authority.ownerId);
          return jsonNoStore(await this.core.importSessionTransfer(envelope));
        }
        if (path === "/internal/interactions/decision") {
          const envelope = parseInteraction(body, { requireDecision: true });
          this.meter.forOwner(envelope.authority.ownerId);
          try {
            return jsonNoStore(await this.core.decide(envelope));
          } finally {
            this.meter.used(this.core.currentSessionId());
            await this.meter.flushClosed().catch(() => undefined);
            await this.syncAlarm({ forceExact: true });
            // The person's Done doesn't wait for this; the assistant's next command queues behind it.
            if (this.core.signedInPagePending()) {
              this.durableState.waitUntil(this.exclusive(() => this.openSignedInPage()));
            }
          }
        }
        if (path === "/internal/owners/profile/reset") {
          const result = await this.core.reset(parseProfileReset(body));
          await this.meter.flushClosed().catch(() => undefined);
          await this.syncAlarm({ forceExact: true });
          return jsonNoStore(result);
        }
        if (path === "/internal/owners/purge") {
          await this.durableState.storage.deleteAlarm();
          this.knownAlarmAt = null;
          const result = await this.core.purge(parseOwnerPurge(body));
          this.meter.resetSchemaCache();
          return jsonNoStore(result);
        }
        throw new GatewayError("not_found", 404);
      } catch (error) {
        console.error(
          JSON.stringify({
            service: "browser-profile-session",
            event: "request_failed",
            route: path,
            code: safeErrorCode(error),
          }),
        );
        return publicErrorResponse(error);
      }
    });
  }

  private async openSignedInPage(): Promise<void> {
    try {
      await this.core.openSignedInPage();
    } catch (error) {
      console.error(
        JSON.stringify({
          service: "browser-gateway",
          event: "signed_in_page_failed",
          code: safeErrorCode(error),
        }),
      );
    } finally {
      this.meter.used(this.core.currentSessionId());
      await this.meter.flushClosed().catch(() => undefined);
      await this.syncAlarm({ forceExact: true });
    }
  }

  async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    await this.exclusive(async () => {
      this.knownAlarmAt = null;
      let expireError: unknown;
      try {
        await this.core.expireActive();
      } catch (error) {
        expireError = error;
      }
      await this.meter
        .tick((sessionId) => this.core.closeForBudget(sessionId))
        .catch((error: unknown) => {
          console.error(
            JSON.stringify({
              service: "browser-gateway",
              event: "browser_meter_tick_failed",
              code: safeErrorCode(error),
            }),
          );
        });
      if (expireError !== undefined) {
        // Cloudflare stops retrying a failing alarm after six attempts.
        if ((alarmInfo?.retryCount ?? 0) >= 5) {
          console.error(
            JSON.stringify({
              service: "browser-gateway",
              event: "human_control_cleanup_deferred",
              code: safeErrorCode(expireError),
              retryCount: alarmInfo?.retryCount ?? 0,
            }),
          );
          await this.syncAlarm({
            forceExact: true,
            extraDeadline: this.now() + 30_000,
          });
          return;
        }
        await this.syncAlarm({ forceExact: true });
        throw expireError;
      }
      await this.syncAlarm({ forceExact: true });
    });
  }
}
