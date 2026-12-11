import { setTimeout as delay } from "node:timers/promises";
import {
  logProcessSignal,
  pidIsAlive,
  readProcessCommand,
  readProcessGroup,
  readProcessIdentity,
  recordProcess,
  signalRecordedProcess,
} from "../../../../packages/node-shared/shared/process-identity.ts";

export { logProcessSignal, pidIsAlive, readProcessCommand, readProcessIdentity, recordProcess, signalRecordedProcess };

export const stopRecordedProcess = async (recorded, { reason, termMs = 4_000, killMs = 2_000 }) => {
  if (!recorded?.pid || !pidIsAlive(recorded.pid)) return "gone";
  const group = process.platform !== "win32" && readProcessGroup(recorded.pid) === recorded.pid;
  for (const [signal, waitMs] of [["SIGTERM", termMs], ["SIGKILL", killMs]]) {
    const outcome = signalRecordedProcess(recorded, signal, { reason, group });
    if (outcome !== "sent") return outcome;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && pidIsAlive(recorded.pid)) await delay(100);
    if (!pidIsAlive(recorded.pid)) return "sent";
  }
  return "sent";
};
