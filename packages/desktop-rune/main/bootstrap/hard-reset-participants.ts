export type HardResetParticipant = {
  closeForReset(): void | Promise<void>;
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
