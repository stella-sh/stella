// A desktop App's helper serves the App on the person's other devices too (their phone, the web, another
// computer): those send each call here (`helper.fetch`, through Stella's cloud or the direct device link), and
// this computer passes it to the helper exactly as the App's own fetch would: only to an App Stella saved here
// with that helper (the helper-trust record still matching), only to that helper's port, with its token, every
// redirect hop checked, the same 300 s and 8 MB. And it tells the account which Apps' helpers run here, so the
// other devices know where to send them (`viewIndex.claimHelpers`).
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { HELPER_FETCH_LIMITS, type HelperFetchResult } from "@stella/contracts/turn-plane/device-requests";
import { viewIndexId } from "@stella/contracts/backend/view-index";
import { trustedViewHelpers, verifyViewHelper, viewHelperTrustDir } from "@stella/views/helper-trust";
import { VIEW_FILE_RE, viewIdentityFromPath } from "@stella/views/paths";
import { publicFetch } from "./public-fetch";
import { HELPER_TOKEN_HEADER, helperFileFor, type ViewHelpers } from "./view-helpers";
import { watchDir } from "./dir-watch";
import { trashPaths } from "./os-trash";
import { t } from "../../main/services/i18n-service.js";

/** How long a helper keeps running after the last call from another device (a model stays loaded between generations). */
const REMOTE_HOLD_MS = 10 * 60_000;
const RECHECK_MS = 6 * 60 * 60_000;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
/** Headers the hop sets itself, or that would let a caller speak for the helper's token. */
const DROPPED_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "keep-alive", "upgrade", "te", "trailer", HELPER_TOKEN_HEADER.toLowerCase()]);

const refused = (message: string, code: "not_found" | "forbidden" | "too_large" | "bad_request") => Object.assign(new Error(message), { code });

export function remoteHelperCalls(helpers: ViewHelpers, dataDir: () => string) {
  const holds = new Map<string, { release: () => void; timer: ReturnType<typeof setTimeout> }>();
  const keep = (viewFile: string) => {
    const held = holds.get(viewFile);
    if (held) clearTimeout(held.timer);
    const release = held?.release ?? helpers.hold(viewFile);
    const timer = setTimeout(() => {
      holds.delete(viewFile);
      release();
    }, REMOTE_HOLD_MS);
    timer.unref?.();
    holds.set(viewFile, { release, timer });
  };

  const fetch = async (params: Record<string, unknown>): Promise<HelperFetchResult> => {
    const filePath = typeof params.filePath === "string" ? params.filePath : "";
    if (!filePath || !isAbsolute(filePath) || !VIEW_FILE_RE.test(filePath) || !existsSync(filePath)) {
      throw refused(t("desktop.views.helperRemote.appGone"), "not_found");
    }
    const helperFile = helperFileFor(filePath);
    if (!helperFile) throw refused(t("desktop.views.helperRemote.noHelper"), "not_found");
    const trust = verifyViewHelper(dataDir(), filePath, helperFile);
    if (!trust.ok) {
      throw refused(
        trust.reason === "untrusted"
          ? t("desktop.views.helperRemote.untrusted")
          : t("desktop.views.helperRemote.changed"),
        "forbidden",
      );
    }
    const path = typeof params.path === "string" ? params.path : "/";
    if (!path.startsWith("/") || path.startsWith("//") || path.length > 8_192) throw refused(t("desktop.views.helperRemote.badPath"), "bad_request");
    const method = (typeof params.method === "string" ? params.method : "GET").toUpperCase();
    if (!METHODS.has(method)) throw refused(t("desktop.views.helperRemote.badMethod", { method }), "bad_request");
    const headers: Record<string, string> = {};
    if (params.headers && typeof params.headers === "object" && !Array.isArray(params.headers)) {
      for (const [name, value] of Object.entries(params.headers as Record<string, unknown>)) {
        if (typeof value === "string" && !DROPPED_HEADERS.has(name.toLowerCase())) headers[name] = value;
      }
    }
    const body = typeof params.body === "string" ? params.body : undefined;
    if (body !== undefined && Buffer.byteLength(body) > HELPER_FETCH_LIMITS.bodyBytes) {
      throw refused(t("desktop.views.helperRemote.tooLarge", { megabytes: HELPER_FETCH_LIMITS.bodyBytes / (1024 * 1024) }), "too_large");
    }
    keep(filePath);
    const base = await helpers.url(filePath);
    const endpoint = helpers.endpoint(filePath);
    if (!endpoint) throw new Error("The App's helper stopped before it could answer.");
    const target = new URL(path, base);
    // "/\\host" and similar resolve to another origin: only the helper itself is reachable from here.
    if (target.origin !== new URL(base).origin) throw refused(t("desktop.views.helperRemote.badPath"), "bad_request");
    const response = await publicFetch(
      target,
      { method, headers, ...(body !== undefined && method !== "GET" && method !== "HEAD" ? { body } : {}) },
      { allowPrivate: false, helper: { port: endpoint.port, headers: { [HELPER_TOKEN_HEADER]: endpoint.token } }, timeoutMs: HELPER_FETCH_LIMITS.timeoutMs, maxBytes: HELPER_FETCH_LIMITS.responseBytes },
    );
    return { status: response.status, statusText: response.statusText, headers: response.headers, body: response.body };
  };

  /** The Apps (their Apps ids) whose helpers run here: saved here with a helper that still matches its record. */
  const helperApps = (): Map<string, { view: string; helper: string }> => {
    const ids = new Map<string, { view: string; helper: string }>();
    for (const record of trustedViewHelpers(dataDir())) {
      const named = viewIdentityFromPath(record.view);
      if (!named || !existsSync(record.view)) continue;
      const helperFile = helperFileFor(record.view);
      if (!helperFile || !verifyViewHelper(dataDir(), record.view, helperFile).ok) continue;
      ids.set(viewIndexId(named.conversationId, named.slug), { view: record.view, helper: helperFile });
    }
    return ids;
  };

  /** Apps the user deleted for good (from Recently deleted, on any device): their helpers go to the system Trash. */
  const letGo = async (purged: readonly string[], apps: Map<string, { view: string; helper: string }>): Promise<boolean> => {
    let gone = false;
    for (const id of purged) {
      const app = apps.get(id);
      if (!app) continue;
      helpers.forget(app.view);
      // A helper on a drive with no Trash stays where it is: nothing here deletes for good without the person asking.
      const [outcome] = await trashPaths([app.helper]);
      if (outcome?.ok) {
        gone = true;
        console.info(`[views] the helper of an App deleted for good (${id}) went to the Trash`);
      } else {
        console.error(`[views] couldn't move the helper of an App deleted for good (${id}) to the Trash:`, outcome?.error);
      }
    }
    return gone;
  };

  type Claimer = { call(name: string, args: unknown): Promise<unknown> };
  let claimer: { backend: Claimer; deviceId: () => string | null } | null = null;
  let claimTimer: ReturnType<typeof setTimeout> | null = null;
  let lastClaim = "";
  let unwatch: (() => void) | null = null;
  let warned = false;
  const claim = async () => {
    const current = claimer;
    if (!current) return;
    const deviceId = current.deviceId();
    if (!deviceId) {
      scheduleClaim(5_000);
      return;
    }
    const apps = helperApps();
    const ids = [...apps.keys()].sort();
    const key = `${deviceId}\0${ids.join("\0")}`;
    if (key === lastClaim) return;
    try {
      const answer = (await current.backend.call("viewIndex.claimHelpers", { deviceId, ids })) as { purged?: unknown } | null;
      if (claimer === current) {
        lastClaim = key;
        scheduleRecheck();
      }
      const purged = Array.isArray(answer?.purged) ? answer.purged.filter((id): id is string => typeof id === "string") : [];
      if (purged.length > 0 && (await letGo(purged, apps))) scheduleClaim();
    } catch (error) {
      if (!warned) console.error("[views] couldn't tell your account which Apps' helpers run here:", error instanceof Error ? error.message : error);
      warned = true;
      if (claimer === current) scheduleClaim(60_000);
    }
  };
  /** Now and then the claim is sent again even when nothing here changed, so an App deleted for good elsewhere lets its helper go. */
  let recheckTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleRecheck = () => {
    if (recheckTimer) clearTimeout(recheckTimer);
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      lastClaim = "";
      scheduleClaim(0);
    }, RECHECK_MS);
    recheckTimer.unref?.();
  };
  const scheduleClaim = (delayMs = 1_000) => {
    if (claimTimer) clearTimeout(claimTimer);
    claimTimer = setTimeout(() => {
      claimTimer = null;
      void claim();
    }, delayMs);
    claimTimer.unref?.();
  };

  return {
    fetch,
    /** Keeps the account's record of the Apps whose helpers run here current, while signed in. */
    claimFor(backend: Claimer | null, deviceId: () => string | null) {
      claimer = backend ? { backend, deviceId } : null;
      lastClaim = "";
      if (!backend) {
        if (recheckTimer) clearTimeout(recheckTimer);
        recheckTimer = null;
        unwatch?.();
        unwatch = null;
        return;
      }
      unwatch ??= watchDir(viewHelperTrustDir(dataDir()), () => scheduleClaim());
      scheduleClaim(2_000);
    },
    dispose() {
      if (claimTimer) clearTimeout(claimTimer);
      claimTimer = null;
      if (recheckTimer) clearTimeout(recheckTimer);
      recheckTimer = null;
      unwatch?.();
      unwatch = null;
      claimer = null;
      for (const held of holds.values()) {
        clearTimeout(held.timer);
        held.release();
      }
      holds.clear();
    },
  };
}