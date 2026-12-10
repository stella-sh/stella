import { Notification } from "../../host/platform/index.ts";
import { FINISH_CONNECT_PATH } from "@stella/contracts/backend/integrations";
import { t } from "./i18n-service.js";

export type ConnectClaimDeps = {
  getBackendUrl: () => string | null;
  getAuthToken: () => Promise<string | null>;
  focusApp: () => void;
};

const notify = (title: string, body: string) => {
  if (Notification.isSupported()) new Notification({ title, body }).show();
};

export const redeemConnectClaim = async (deps: ConnectClaimDeps, code: string): Promise<boolean> => {
  deps.focusApp();
  const backendUrl = deps.getBackendUrl();
  const token = await deps.getAuthToken().catch(() => null);
  if (!backendUrl || !token) {
    notify(t("cloudConnector.googleClaim.failed"), t("cloudConnector.googleClaim.signInFirst"));
    return false;
  }
  try {
    const response = await fetch(`${backendUrl.replace(/\/+$/u, "")}${FINISH_CONNECT_PATH}`, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ connectCode: code }),
      signal: AbortSignal.timeout(30_000),
    });
    const payload = (await response.json().catch(() => null)) as {
      email?: unknown;
      error?: unknown;
    } | null;
    if (!response.ok || typeof payload?.email !== "string") {
      notify(
        t("cloudConnector.googleClaim.failed"),
        typeof payload?.error === "string" && payload.error
          ? payload.error
          : t("cloudConnector.googleClaim.failedBody"),
      );
      return false;
    }
    notify(t("cloudConnector.googleClaim.connected"), t("cloudConnector.googleClaim.connectedBody", { email: payload.email }));
    return true;
  } catch {
    notify(t("cloudConnector.googleClaim.failed"), t("cloudConnector.googleClaim.checkConnection"));
    return false;
  }
};
