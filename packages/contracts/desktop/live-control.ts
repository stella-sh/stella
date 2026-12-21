export type LiveWindow = { id: number; app: string; title: string };

/** Transient, local to the Mac running this session. Never journaled. */
export type LiveState = {
  revision: number;
  phase: 'idle' | 'watching' | 'acting' | 'confirm' | 'paused' | 'done' | 'error';
  window?: LiveWindow;
  message: string;
  actions: number;
  approval?: { ticket: string; description: string };
  latencyMs?: number;
  takenOver?: boolean;
};
