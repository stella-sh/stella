// What else keeps files open under the Stella data folder that Delete data removes
// (`HARD_RESET_MUTABLE_HOME_PATHS`): each lets go of them before the folders go and opens again after.
// The Rune host's own owner store (`local-owner`) joins here; Electron has nothing else that does.

export type HardResetParticipant = {
  /** Lets go of its files; whatever it serves waits until `reopen`. */
  closeForReset(): void | Promise<void>;
  /** Opens again on the emptied folders. */
  reopen(): void | Promise<void>;
};

const participants = new Set<HardResetParticipant>();

export const joinHardReset = (participant: HardResetParticipant): (() => void) => {
  participants.add(participant);
  return () => participants.delete(participant);
};

export const closeHardResetParticipants = async (): Promise<void> => {
  for (const participant of participants) await participant.closeForReset();
};

export const reopenHardResetParticipants = async (): Promise<void> => {
  const failures: unknown[] = [];
  for (const participant of participants) {
    try {
      await participant.reopen();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
};
