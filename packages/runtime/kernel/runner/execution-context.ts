import { availableParallelism, homedir, hostname, loadavg } from "node:os";
import { statfsSync } from "node:fs";
import { machineLoadChanged, type MachineLoad } from "@stella/contracts/machine-load";
import * as Effect from "effect/Effect";
import type { BackendClient } from "@stella/contracts/backend/client";
import type { ViewArgs, ViewName, ViewResult } from "@stella/contracts/backend/api";
import {
  createExecutionContextSnapshot,
  mediaAccessForAudience,
  readExecutionContextSnapshot,
  type EmailAccess,
  type ExecutionContextSnapshot,
  type MediaAccess,
} from "@stella/contracts/execution-context";
import { getImageGenerationPreferences } from "@stella/node-shared/preferences/local-preferences.js";
import { hasAccessibleLocalLlmApiKey } from "../storage/local-llm-credential-access.js";
import { DEVICES_PATH, type DeviceDestination } from "@stella/contracts/turn-plane/placement";
import { EMOTES_PATH, emoteAccessOf, readEmoteList, type EmoteAccess, type EmoteList } from "@stella/contracts/emotes";
import { forgetGatewaySessionCapabilities } from "../gateway-session.js";
import type { BillingStatus } from "@stella/contracts/backend/billing";
import type { AccountStanding } from "@stella/contracts/account-standing";
import { alwaysOnIsActive } from "@stella/contracts/always-on-status";
import { messagesAwarenessOf, type MessagesAwareness } from "@stella/contracts/messages-awareness";

const MAX_CATALOG_BYTES = 128 * 1024;
const FALLBACK_READ_TIMEOUT_MS = 1_000;

type HeldView<T> = { client: BackendClient; value?: T; failed: boolean; stop(): void };
const heldViews = new Map<string, HeldView<unknown>>();

const holdView = <K extends ViewName>(
  client: BackendClient,
  view: K,
  args: ViewArgs<K>,
  onChange?: (value: ViewResult<K>, before: ViewResult<K> | undefined) => void,
): HeldView<ViewResult<K>> => {
  const existing = heldViews.get(view) as HeldView<ViewResult<K>> | undefined;
  if (existing?.client === client) return existing;
  existing?.stop();
  const held: HeldView<ViewResult<K>> = { client, failed: false, stop: () => {} };
  heldViews.set(view, held as HeldView<unknown>);
  held.stop = client.watch(
    view,
    args,
    (value) => {
      const before = held.value;
      held.value = value;
      held.failed = false;
      onChange?.(value, before);
    },
    () => {
      held.failed = true;
    },
  );
  return held;
};

export const pushedDevices = (client: BackendClient | null): DeviceDestination[] | undefined => {
  if (!client) return undefined;
  const held = holdView(client, "devices.list", {});
  return held.failed ? undefined : held.value?.devices;
};

const readCatalog = async (response: Response): Promise<unknown> => {
  if (Number(response.headers.get("content-length")) > MAX_CATALOG_BYTES) {
    await response.body?.cancel();
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_CATALOG_BYTES) {
        await reader.cancel();
        return undefined;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
};

const readBillingStatus = async (client: BackendClient): Promise<BillingStatus | null> => {
  holdView(client, "billing.status", {}, (now, before) => {
    if (before && before.plan !== now.plan) forgetGatewaySessionCapabilities();
  });
  const held = client.peek("billing.status", {});
  if (held) return held.value;
  return await client.read("billing.status", {}, { timeoutMs: FALLBACK_READ_TIMEOUT_MS }).catch(() => null);
};

const readMediaPlan = async (
  client: BackendClient | null,
): Promise<MediaAccess["stella"] | null> => {
  const status = client ? await readBillingStatus(client) : null;
  if (!status?.authenticated) return null;
  return status.isAnonymous ? "sign_in" : mediaAccessForAudience(status.plan);
};

export const loadAccountStanding = async (client: BackendClient | null): Promise<AccountStanding | undefined> => {
  const status = client ? await readBillingStatus(client) : null;
  return status?.authenticated && !status.isAnonymous ? status.standing : undefined;
};

export const loadMediaAccess = async (args: {
  stellaDataDir: string;
  hasConnectedAccount: boolean;
  client: BackendClient | null;
}): Promise<MediaAccess | undefined> => {
  const stella = args.hasConnectedAccount ? await readMediaPlan(args.client) : "sign_in";
  if (!stella) return undefined;
  const preference = getImageGenerationPreferences(args.stellaDataDir).provider;
  return {
    stella,
    ...(preference !== "stella"
      ? {
          ownImageKey: {
            provider: preference,
            saved: hasAccessibleLocalLlmApiKey(args.stellaDataDir, preference),
          },
        }
      : {}),
  };
};

export const loadEmailAccess = async (client: BackendClient | null): Promise<EmailAccess | undefined> => {
  if (!client) return undefined;
  const held = holdView(client, "email.accounts", {});
  const accounts = held.value
    ? held.value.accounts
    : await Effect.runPromise(
        Effect.callback<string[]>((resume) => {
          let stop: (() => void) | null = null;
          let settled = false;
          const settle = (value: string[]) => {
            if (settled) return;
            settled = true;
            resume(Effect.succeed(value));
            queueMicrotask(() => stop?.());
          };
          stop = client.watch("email.accounts", {}, (value) => settle(value.accounts), () => settle([]));
          return Effect.sync(() => {
            settled = true;
            stop?.();
          });
        }).pipe(Effect.timeoutOrElse({ duration: FALLBACK_READ_TIMEOUT_MS, orElse: () => Effect.succeed([] as string[]) })),
      );
  return accounts.length > 0 ? { accounts } : undefined;
};

const EMOTE_LIST_TTL_MS = 60 * 60_000;
let emoteList: { baseUrl: string; at: number; list: Promise<EmoteList | null> } | null = null;

const fetchEmoteList = (baseUrl: string, fetchImpl: typeof fetch = fetch): Promise<EmoteList | null> => {
  const now = Date.now();
  if (emoteList?.baseUrl === baseUrl && now - emoteList.at < EMOTE_LIST_TTL_MS) return emoteList.list;
  const list = fetchImpl(`${baseUrl.replace(/\/+$/, "")}${EMOTES_PATH}`, { signal: AbortSignal.timeout(5_000) })
    .then(async (response) => (response.ok ? readEmoteList(await response.json()) : null))
    .catch(() => null);
  emoteList = { baseUrl, at: now, list };
  void list.then((value) => {
    if (!value && emoteList?.list === list) emoteList = null;
  });
  return list;
};

export const loadEmoteAccess = async (
  client: BackendClient | null,
  baseUrl: string | null,
  fetchImpl?: typeof fetch,
): Promise<EmoteAccess | undefined> => {
  if (!client || !baseUrl) return undefined;
  const held = holdView(client, "preferences.get", {});
  const enabled = held.value
    ? held.value.emotesEnabled
    : await Effect.runPromise(
        Effect.callback<boolean>((resume) => {
          let stop: (() => void) | null = null;
          let settled = false;
          const settle = (value: boolean) => {
            if (settled) return;
            settled = true;
            resume(Effect.succeed(value));
            queueMicrotask(() => stop?.());
          };
          stop = client.watch("preferences.get", {}, (value) => settle(value.emotesEnabled === true), () => settle(false));
          return Effect.sync(() => {
            settled = true;
            stop?.();
          });
        }).pipe(Effect.timeoutOrElse({ duration: FALLBACK_READ_TIMEOUT_MS, orElse: () => Effect.succeed(false) })),
      );
  if (!enabled) return undefined;
  const list = await fetchEmoteList(baseUrl, fetchImpl);
  return list ? emoteAccessOf(list) : undefined;
};

/** Always-on Stella is on for this account, held live so turning it off takes the guidance out at the next turn. */
export const loadAlwaysOn = async (client: BackendClient | null): Promise<boolean> => {
  if (!client) return false;
  const held = holdView(client, "alwaysOn.status", {});
  if (held.failed) return false;
  if (held.value) return alwaysOnIsActive(held.value);
  const status = await client.read("alwaysOn.status", {}, { timeoutMs: FALLBACK_READ_TIMEOUT_MS }).catch(() => null);
  return alwaysOnIsActive(status);
};

/** Who has unread messages in Messages, held live so the count is current at every turn without reading a message. */
export const loadMessagesAwareness = async (client: BackendClient | null): Promise<MessagesAwareness | undefined> => {
  if (!client) return undefined;
  const held = holdView(client, "social.inbox", {});
  if (held.failed) return undefined;
  if (held.value) return messagesAwarenessOf(held.value);
  const inbox = await client.read("social.inbox", {}, { timeoutMs: FALLBACK_READ_TIMEOUT_MS }).catch(() => null);
  return messagesAwarenessOf(inbox);
};

export const loadDeviceExecutionContext = async (args: {
  deviceId: string;
  baseUrl: string | null;
  authToken: string | null;
  client?: BackendClient | null;
  fetchImpl?: typeof fetch;
  loadMedia?: () => Promise<MediaAccess | undefined>;
  loadEmail?: () => Promise<EmailAccess | undefined>;
  loadEmotes?: () => Promise<EmoteAccess | undefined>;
  loadMessages?: () => Promise<MessagesAwareness | undefined>;
  loadAlwaysOn?: () => Promise<boolean>;
}): Promise<ExecutionContextSnapshot> => {
  const [snapshot, media, email, emotes, messages, alwaysOn] = await Promise.all([
    loadDevices(args),
    args.loadMedia?.().catch(() => undefined),
    args.loadEmail?.().catch(() => undefined),
    args.loadEmotes?.().catch(() => undefined),
    args.loadMessages?.().catch(() => undefined),
    args.loadAlwaysOn?.().catch(() => false),
  ]);
  return {
    ...snapshot,
    ...(media ? { media } : {}),
    ...(email ? { email } : {}),
    ...(emotes ? { emotes } : {}),
    ...(messages ? { messages } : {}),
    ...(alwaysOn ? { alwaysOn: true as const } : {}),
  };
};

const fetchDevices = async (args: {
  baseUrl: string;
  authToken: string;
  fetchImpl?: typeof fetch;
}): Promise<unknown> => {
  try {
    const response = await (args.fetchImpl ?? fetch)(
      `${args.baseUrl.replace(/\/+$/, "")}${DEVICES_PATH}`,
      {
        headers: { Authorization: `Bearer ${args.authToken}` },
        signal: AbortSignal.timeout(FALLBACK_READ_TIMEOUT_MS),
      },
    );
    if (!response.ok) return undefined;
    const body = await readCatalog(response);
    return body && typeof body === "object" && "devices" in body ? body.devices : undefined;
  } catch {
    return undefined;
  }
};

type FetchedDevices = { devices?: unknown; pending?: Promise<void> };
const fetchedDevices = new WeakMap<BackendClient, FetchedDevices>();

let localMachine: MachineLoad | undefined;

/**
 * This computer's own load and free disk, in the bands computers report (contracts/machine-load.ts), for its own
 * line in the device list when the list from the cloud doesn't carry them yet.
 */
const localMachineLoad = (): MachineLoad | undefined => {
  if (process.platform === "win32") return undefined;
  try {
    const disk = statfsSync(homedir());
    const next = {
      load: Math.round(loadavg()[0] ?? 0),
      cores: availableParallelism(),
      diskFreeGb: Math.round((disk.bavail * disk.bsize) / 1e9),
    };
    if (machineLoadChanged(localMachine, next)) localMachine = next;
  } catch {}
  return localMachine;
};

const withLocalMachine = (snapshot: ExecutionContextSnapshot, deviceId: string): ExecutionContextSnapshot => {
  if (!snapshot.devices.some((device) => device.deviceId === deviceId && device.online && !device.machine)) return snapshot;
  const machine = localMachineLoad();
  if (!machine) return snapshot;
  return {
    ...snapshot,
    devices: snapshot.devices.map((device) =>
      device.deviceId === deviceId && device.online && !device.machine ? { ...device, machine } : device,
    ),
  };
};

const loadDevices = async (args: {
  deviceId: string;
  baseUrl: string | null;
  authToken: string | null;
  client?: BackendClient | null;
  fetchImpl?: typeof fetch;
}): Promise<ExecutionContextSnapshot> => {
  const destination = {
    kind: "device",
    deviceId: args.deviceId,
    label: hostname() || args.deviceId,
  } as const;
  const known = (devices: unknown) => {
    if (devices === undefined) return undefined;
    const snapshot = readExecutionContextSnapshot({ executionContext: { devices, destination, devicesKnown: true } });
    return snapshot && withLocalMachine(snapshot, args.deviceId);
  };
  const held = args.client ? holdView(args.client, "devices.list", {}) : undefined;
  const pushed = known(held?.value?.devices);
  if (pushed) return pushed;
  if (args.baseUrl && args.authToken) {
    const http = { baseUrl: args.baseUrl, authToken: args.authToken, fetchImpl: args.fetchImpl };
    if (!args.client) return known(await fetchDevices(http)) ?? createExecutionContextSnapshot({ devices: null, destination });
    let fallback = fetchedDevices.get(args.client);
    if (!fallback) fetchedDevices.set(args.client, (fallback = {}));
    const state = fallback;
    const refresh = () =>
      (state.pending ??= fetchDevices(http)
        .then((devices) => {
          if (devices !== undefined) state.devices = devices;
        })
        .finally(() => {
          state.pending = undefined;
        }));
    if (state.devices === undefined) await refresh();
    else void refresh();
    const last = known(state.devices);
    if (last) return last;
  }
  return createExecutionContextSnapshot({ devices: null, destination });
};
