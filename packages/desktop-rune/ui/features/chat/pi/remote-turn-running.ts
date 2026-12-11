import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import type { LiveTurn } from "@stella/contracts/conversation-store-reducer";
import type { PiRemoteTurn } from "@stella/contracts/pi-chat";

const AGENT_OPERATION = /^pia:/;

const ownTurn = (turnId: string, deviceId: string) =>
  turnId.startsWith(`desktop:${deviceId}:`) || turnId.startsWith(`voice:${deviceId}:`);

/** The turn running on another computer or in the cloud, by its turn id, or null when none is. */
export const remoteTurnRunning = ({
  socketLive,
  live,
  records,
  polled,
  ownDeviceId,
  deviceless = false,
}: {
  socketLive: boolean;
  live: LiveTurn | null;
  records: readonly JournalRecord[];
  polled: readonly PiRemoteTurn[];
  ownDeviceId: string | null;
  deviceless?: boolean;
}): string | null => {
  if (!socketLive) return polled[0]?.turnId ?? null;
  const ended = new Set<string>();
  const agentOperations = new Set<string>();
  for (const record of records) {
    if (record.kind === "turn" && record.phase !== "started") ended.add(record.turnId);
    else if (record.kind === "message" && record.role === "user" && AGENT_OPERATION.test(record.clientMsgId ?? "")) {
      agentOperations.add(record.turnId);
    }
  }
  const polledTurn = polled.find((turn) => !ended.has(turn.turnId));
  if (polledTurn) return polledTurn.turnId;
  if (!live || (!ownDeviceId && !deviceless)) return null;
  if (ownDeviceId && ownTurn(live.turnId, ownDeviceId)) return null;
  return !agentOperations.has(live.turnId) && !ended.has(live.turnId) ? live.turnId : null;
};
