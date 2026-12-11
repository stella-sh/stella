import { useEffect, useState } from "react";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";

const RETRY_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
const wakeListeners = new Set<() => void>();

export const wakeTelemetryAccountSync = (): void => {
  for (const listener of wakeListeners) listener();
};

function AccountTelemetryBridge() {
  const account = useBackendValue("preferences.get", {});
  const accountEnabled = account?.telemetryEnabled;
  const accountSet = account?.telemetrySet;
  const [wake, setWake] = useState(0);

  useEffect(() => {
    const listener = () => setWake((n) => n + 1);
    wakeListeners.add(listener);
    return () => {
      wakeListeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (typeof accountEnabled !== "boolean") return;
    const system = window.desktop?.system;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    const apply = async () => {
      try {
        if (accountSet === false) {
          // The account never chose, so its "on" is only the default: this computer keeps its own
          // choice, and a computer that was turned off makes the account off too.
          const local = await system?.getTelemetryEnabled?.();
          if (cancelled || !local || local.enabled) return;
          await backendClient.call("preferences.set", { telemetryEnabled: false });
          // Off only to wait for the opt-in answer: a yes turns the account back on.
          if (local.held) await system?.noteTelemetryAccountHeld?.();
          return;
        }
        const state =
          accountEnabled === false || accountSet === true
            ? await system?.setTelemetryEnabled?.(accountEnabled, { mirrorAccount: true })
            : await system?.getTelemetryEnabled?.();
        if (cancelled || !state?.accountOffPending) return;
        await backendClient.call("preferences.set", {
          telemetryEnabled: false,
        });
      } catch {
        if (cancelled) return;
        // Each try again waits twice as long as the last (jittered), up to RETRY_MAX_MS.
        const ceiling = Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** failures);
        failures += 1;
        timer = setTimeout(() => void apply(), ceiling / 2 + Math.random() * (ceiling / 2));
      }
    };
    void apply();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [accountEnabled, accountSet, wake]);

  return null;
}

export function TelemetryPreferenceBridge() {
  const mode = useCloudConversationSession();
  if (!mode.isCloudConversationReady) return null;
  const key = `${mode.accountScope}:${mode.identityRevision}:${mode.ownerSubject ?? "missing"}`;
  return <AccountTelemetryBridge key={key} />;
}
