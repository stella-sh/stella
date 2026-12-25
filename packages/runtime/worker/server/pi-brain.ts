import type { DesktopBrain } from "@stella/agent/host/desktop-execution";
import { BackendClient } from "@stella/contracts/backend/client";
import { ConversationGoneError, conversationGoneStatus } from "@stella/contracts/conversation-gone";
import { METHOD_NAMES } from "@stella/contracts/protocol";
import { piBrainPath, type PiBrainRecord, type PiBrainResponse } from "@stella/contracts/turn-plane/pi-brain";
import { inWorkOf, signInForWork, workAccountOf } from "../../kernel/shared/work-accounts.js";
import type * as HostBus from "./host-bus.js";
import type { OpenSession } from "./sessions.js";

const BRAIN_TIMEOUT_MS = 15_000;

export const brainFor = (
  session: OpenSession,
  hostBus: HostBus.Interface,
  conversationId: string,
): DesktopBrain | undefined => {
  if (conversationId.startsWith("local_")) return undefined;
  const ownAuth = () => inWorkOf(conversationId, () => signInForWork(session.runnerCell.get()?.getStellaSiteAuth() ?? null));
  const call = async (init?: RequestInit): Promise<PiBrainRecord | null> => {
    const auth = ownAuth();
    if (!auth) throw new Error("Sign in to Stella to move Stella between this computer and the cloud.");
    const response = await fetch(`${auth.baseUrl.replace(/\/+$/, "")}${piBrainPath(conversationId)}`, {
      ...init,
      headers: { authorization: `Bearer ${auth.authToken}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(BRAIN_TIMEOUT_MS),
    });
    const gone = conversationGoneStatus(response.status);
    if (gone) throw new ConversationGoneError(`Where Stella runs could not be read (${response.status}).`, gone);
    const body = (await response.json().catch(() => null)) as (PiBrainResponse & { error?: string }) | null;
    if (!response.ok || !body) throw new Error(body?.error ?? `Where Stella runs could not be read (${response.status}).`);
    session.runnerCell.get()?.brainLeases.note(conversationId, body.record);
    return body.record;
  };
  return {
    read: () => call(),
    set: async (host, options) => {
      const record = await call({
        method: "POST",
        body: JSON.stringify(
          options?.failover
            ? { ...host, failover: true, ...(options.seenEpoch !== undefined ? { seenEpoch: options.seenEpoch } : {}) }
            : { ...host, ...(options?.by ? { by: options.by } : {}) },
        ),
      });
      if (!record) throw new Error("The cloud did not record where Stella runs.");
      return record;
    },
    handOff: async (host, brief, model) => {
      ownAuth();
      const result = (await hostBus.request(
        METHOD_NAMES.HOST_EXECUTION_DESTINATION_SWITCH,
        {
          conversationId,
          target: host.host === "cloud" ? { mode: "cloud" } : { mode: "device", deviceId: host.deviceId },
          prompt: brief,
          ...(model ? { model } : {}),
          brain: true,
          workAccount: workAccountOf(conversationId),
        },
        { retryOnDisconnect: true },
      )) as { ok?: boolean; error?: string } | null;
      if (!result?.ok) throw new Error(result?.error ?? "Stella's brief could not be handed on.");
    },
    setHome: async (deviceId) => {
      const auth = ownAuth();
      if (!auth) throw new Error("Sign in to Stella to choose where Stella runs.");
      const client = new BackendClient({ baseUrl: auth.baseUrl, getToken: async () => auth.authToken });
      await client.call("devices.setBrainHome", { deviceId });
    },
    note: async (host, note) => {
      ownAuth();
      const result = (await hostBus.request(
        METHOD_NAMES.HOST_PI_BRAIN_NOTE,
        {
          conversationId,
          target: host.host === "cloud" ? { mode: "cloud" } : { mode: "device", deviceId: host.deviceId },
          prompt: note.text,
          id: note.id,
          workAccount: workAccountOf(conversationId),
        },
        { retryOnDisconnect: true },
      )) as { ok?: boolean; unavailable?: boolean; error?: string } | null;
      if (result?.ok) return true;
      if (result?.unavailable) return false;
      throw new Error(result?.error ?? "The note could not reach where Stella runs.");
    },
  };
};
