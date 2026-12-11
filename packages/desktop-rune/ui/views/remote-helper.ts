// How this device reaches a desktop App's helper on another of the person's computers (views hosts call it
// through `withRemoteHelpers`, packages/views/src/remote-helper.ts). The App's entry in Apps names the
// computer that runs its helper (`helperDeviceId`, claimed by that computer); a call goes there through
// Stella's cloud (`helper.fetch`, a device request) and comes back whole. A chat on a computer paired over the
// direct device link (no account) goes over that link instead. When that computer is off, the App hears it
// in plain words: "Needs <computer>. Turn it on to use this App."
import { viewIndexId, type IndexedViewSource } from "@stella/contracts/backend/view-index";
import {
  HELPER_FETCH_LIMITS,
  deviceRequestPath,
  type HelperFetchParams,
  type HelperFetchResult,
} from "@stella/contracts/turn-plane/device-requests";
import type { DevicesResponse } from "@stella/contracts/turn-plane/placement";
import { viewIdentityFromPath } from "@stella/views/paths";
import { REMOTE_HELPER_ORIGIN, type RemoteHelperApp, type RemoteHelperInit, type RemoteHelpers, type RemoteHelperResponse } from "@stella/views/remote-helper";
import { backendClient } from "@/platform/backend/backend-client";
import { backendUrl } from "@/platform/backend/backend-url";
import { getAuthHeaders } from "@/global/auth/services/auth-token";
import { getDeviceIdOrNull } from "@/platform/desktop/device";
import { translateNow } from "@/shared/i18n";

/** A computer's name as people know it (macOS adds ".local"). */
export const helperComputerName = (label: string | null | undefined): string => label?.trim().replace(/\.local$/iu, "") ?? "";

/** "Needs <computer>. Turn it on to use this App." */
export const helperAwayMessage = (name: string): string =>
  name ? translateNow("app.apps.helperNeedsComputer", { computer: name }) : translateNow("app.apps.helperNeedsItsComputer");

type Route =
  | { kind: "link"; conversationId: string; name: string; online: boolean }
  | { kind: "account"; deviceId: string; name: string; online: boolean };

const ROUTE_TTL_MS = 5_000;
/** How long a call waits for a free slot while the computer is answering as many of them as it takes. */
const BUSY_WAIT_MS = 120_000;

class HelperAway extends Error {}

const p2pConversations = () => globalThis.stella?.host?.p2p?.conversations ?? null;

export function createRemoteHelpers(): RemoteHelpers {
  const routes = new Map<string, { at: number; route: Promise<Route | null> }>();

  const find = async (app: RemoteHelperApp): Promise<Route | null> => {
    const link = p2pConversations();
    if (app.conversationId && link?.owns(app.conversationId) && link.helperFetch) {
      return { kind: "link", conversationId: app.conversationId, name: helperComputerName(link.computerName?.(app.conversationId)), online: !link.away(app.conversationId) };
    }
    const named = viewIdentityFromPath(app.filePath);
    if (!named) return null;
    const view = (await backendClient.read("viewIndex.get", { id: viewIndexId(named.conversationId, named.slug) }, { timeoutMs: 15_000 })) as IndexedViewSource | null;
    const deviceId = view?.helperDeviceId;
    if (!deviceId || deviceId === (await getDeviceIdOrNull().catch(() => null))) return null;
    const devices = (await backendClient.read("devices.list", {}, { timeoutMs: 15_000 }).catch(() => null)) as DevicesResponse | null;
    const device = devices?.devices.find((candidate) => candidate.deviceId === deviceId);
    return { kind: "account", deviceId, name: helperComputerName(device?.label), online: device ? device.online : true };
  };

  const routeOf = (app: RemoteHelperApp, fresh = false): Promise<Route | null> => {
    const key = `${app.conversationId ?? ""}\0${app.filePath}`;
    const known = routes.get(key);
    if (known && !fresh && performance.now() - known.at < ROUTE_TTL_MS) return known.route;
    const route = find(app);
    routes.set(key, { at: performance.now(), route });
    route.catch(() => routes.delete(key));
    return route;
  };

  const elsewhere = () => new Error(translateNow("app.apps.helperElsewhere"));

  const send = async (base: string, deviceId: string, params: HelperFetchParams): Promise<{ response: Response; text: string }> => {
    try {
      const response = await fetch(`${base.replace(/\/+$/u, "")}${deviceRequestPath(deviceId)}`, {
        method: "POST",
        headers: await getAuthHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ requestId: `helper:${crypto.randomUUID()}`, method: "helper.fetch", params }),
        signal: AbortSignal.timeout(HELPER_FETCH_LIMITS.timeoutMs + 30_000),
      });
      return { response, text: await response.text() };
    } catch (error) {
      throw new Error(error instanceof Error && error.name === "TimeoutError" ? translateNow("app.apps.helperTimedOut") : translateNow("app.apps.helperUnreachable"));
    }
  };

  const viaAccount = async (route: Extract<Route, { kind: "account" }>, params: HelperFetchParams): Promise<HelperFetchResult> => {
    if (!backendUrl) throw elsewhere();
    const waitUntil = performance.now() + BUSY_WAIT_MS;
    let sent = await send(backendUrl, route.deviceId, params);
    // A computer already answering as many calls as it takes (a model generating) refuses more without sending
    // them on: wait for a free slot instead of failing the App's call.
    for (let delay = 250; !sent.response.ok && sent.text.includes('"device_busy"') && performance.now() + delay < waitUntil; delay = Math.min(delay * 2, 2_000)) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      sent = await send(backendUrl, route.deviceId, params);
    }
    const { response, text } = sent;
    if (!response.ok) {
      let code = "";
      let message = "";
      try {
        const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
        code = typeof parsed.error?.code === "string" ? parsed.error.code : "";
        message = typeof parsed.error?.message === "string" ? parsed.error.message : "";
      } catch {
        // Not JSON: the status says enough.
      }
      if (code === "device_offline") throw new HelperAway(helperAwayMessage(route.name));
      if (code === "timeout") throw new Error(translateNow("app.apps.helperTimedOut"));
      throw new Error(message || translateNow("app.apps.helperUnreachable"));
    }
    return JSON.parse(text) as HelperFetchResult;
  };

  const viaLink = async (route: Extract<Route, { kind: "link" }>, params: HelperFetchParams): Promise<HelperFetchResult> => {
    const link = p2pConversations();
    if (!link?.helperFetch) throw elsewhere();
    try {
      return await link.helperFetch(route.conversationId, params);
    } catch (error) {
      if ((error as { code?: unknown }).code === "device_offline" || link.away(route.conversationId)) throw new HelperAway(helperAwayMessage(route.name));
      throw error;
    }
  };

  return {
    async url(app) {
      const route = await routeOf(app, true);
      if (!route) throw elsewhere();
      if (!route.online) throw new HelperAway(helperAwayMessage(route.name));
      return REMOTE_HELPER_ORIGIN;
    },
    async fetch(app, path, init: RemoteHelperInit): Promise<RemoteHelperResponse> {
      const route = await routeOf(app);
      if (!route) throw elsewhere();
      if (!route.online) {
        const again = await routeOf(app, true);
        if (!again?.online) throw new HelperAway(helperAwayMessage(again?.name ?? route.name));
      }
      const params: HelperFetchParams = {
        filePath: app.filePath,
        path,
        ...(init.method ? { method: init.method } : {}),
        ...(init.headers ? { headers: init.headers } : {}),
        ...(init.body !== undefined ? { body: init.body } : {}),
      };
      if (init.body !== undefined && new TextEncoder().encode(init.body).byteLength > HELPER_FETCH_LIMITS.bodyBytes) {
        throw new Error(translateNow("app.apps.helperTooBig", { mb: HELPER_FETCH_LIMITS.bodyBytes / (1024 * 1024) }));
      }
      const result = route.kind === "link" ? await viaLink(route, params) : await viaAccount(route, params);
      return { ...result, url: `${REMOTE_HELPER_ORIGIN}${path}` };
    },
  };
}