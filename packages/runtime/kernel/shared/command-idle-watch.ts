import { forkCancelableInterval } from "../integrations/effect-runtime.js";
import { processTreeWorked, sampleProcessTree, type ProcessTreeSample } from "./process-liveness.js";

/**
 * Watches commands left running in the background and says when one looks stuck: its output stopped AND its whole
 * process tree is idle by the operating system's own account (no CPU, disk, network or GPU use, or blocked reading
 * stdin) for `idleMs`. A quiet training run or compile that is working stays silent however long it takes. After a
 * wake the task may decide to keep waiting (a slow remote server), so the next one for the same command comes only
 * after longer silence (`backoffMs`), until it shows life again.
 */
export const COMMAND_IDLE_WAKE_MS = 12 * 60_000;
export const COMMAND_IDLE_BACKOFF_MS = [30 * 60_000, 60 * 60_000, 4 * 60 * 60_000] as const;
const SAMPLE_INTERVAL_MS = 30_000;
const REMEMBERED_COMMANDS = 256;

export type CommandIdleTarget = {
  key: string;
  /** The command's root process, or undefined once it is gone. */
  pid(): number | undefined;
  /** A number that grows whenever the command prints (bytes written so far). */
  outputMark(): number;
  /**
   * Whether a wake can be delivered now (its task is waiting, not mid-turn). While false a due wake is held, not
   * counted against the backoff, and comes once the task is waiting again.
   */
  ready?(): boolean;
};

export type CommandIdleNotice = {
  key: string;
  quietMs: number;
  stdinWait: boolean;
  /** 1 for the first wake since the command last showed life, then 2, 3… */
  wake: number;
  /**
   * When this quiet spell began: with `wake`, it names this wake for good, so a later spell (after the command showed
   * life) is a new wake, never mistaken for one already delivered.
   */
  quietSince: number;
  nextWakeAfterMs: number;
};

type Watched = {
  target: CommandIdleTarget;
  onIdle: (notice: CommandIdleNotice) => void;
  sample?: ProcessTreeSample;
  output: number;
  quietSince: number;
  wakes: number;
  lastWakeAt?: number;
};

export type CommandIdleWatch = {
  watch(target: CommandIdleTarget, onIdle: (notice: CommandIdleNotice) => void): () => void;
  watching(): string[];
  dispose(): void;
};

export const createCommandIdleWatch = (options: {
  idleMs?: number;
  backoffMs?: readonly number[];
  sampleMs?: number;
  now?: () => number;
  report?: (error: unknown) => void;
} = {}): CommandIdleWatch => {
  const idleMs = options.idleMs ?? COMMAND_IDLE_WAKE_MS;
  const backoff = options.backoffMs ?? COMMAND_IDLE_BACKOFF_MS;
  const sampleMs = options.sampleMs ?? Math.min(SAMPLE_INTERVAL_MS, Math.max(1_000, Math.floor(idleMs / 4)));
  const now = options.now ?? (() => Date.now());
  const watched = new Map<string, Watched>();
  // A command is watched again each time its task goes back to waiting; what it showed so far (and how often it woke
  // the task) carries over, so the backoff holds across those turns.
  const remembered = new Map<string, Pick<Watched, "output" | "quietSince" | "wakes" | "lastWakeAt">>();
  const remember = (entry: Watched) => {
    remembered.delete(entry.target.key);
    remembered.set(entry.target.key, {
      output: entry.output,
      quietSince: entry.quietSince,
      wakes: entry.wakes,
      ...(entry.lastWakeAt !== undefined ? { lastWakeAt: entry.lastWakeAt } : {}),
    });
    while (remembered.size > REMEMBERED_COMMANDS) remembered.delete(remembered.keys().next().value!);
  };
  let stopTimer: (() => void) | undefined;
  let ticking = false;

  const waitAfter = (wakes: number): number => (wakes === 0 ? idleMs : backoff[Math.min(wakes - 1, backoff.length - 1)] ?? idleMs);

  const check = async (entry: Watched): Promise<void> => {
    const pid = entry.target.pid();
    if (pid === undefined) return;
    const sample = await sampleProcessTree(pid);
    if (!sample) {
      entry.sample = undefined;
      return;
    }
    const at = now();
    const output = entry.target.outputMark();
    const printed = output !== entry.output;
    const worked = entry.sample !== undefined && processTreeWorked(entry.sample, sample);
    const first = entry.sample === undefined;
    entry.output = output;
    entry.sample = sample;
    if (printed || worked) {
      entry.wakes = 0;
      entry.lastWakeAt = undefined;
      entry.quietSince = at;
      return;
    }
    if (first) return;
    const since = entry.lastWakeAt ?? entry.quietSince;
    if (at - since < waitAfter(entry.wakes)) return;
    if (entry.target.ready && !entry.target.ready()) return;
    entry.wakes += 1;
    entry.lastWakeAt = at;
    entry.onIdle({
      key: entry.target.key,
      quietMs: at - entry.quietSince,
      quietSince: entry.quietSince,
      stdinWait: sample.stdinWait,
      wake: entry.wakes,
      nextWakeAfterMs: waitAfter(entry.wakes),
    });
  };

  const tick = async (): Promise<void> => {
    if (ticking) return;
    ticking = true;
    try {
      for (const entry of [...watched.values()]) {
        if (watched.get(entry.target.key) !== entry) continue;
        await check(entry).catch((error: unknown) => options.report?.(error));
      }
    } finally {
      ticking = false;
    }
  };

  const stopIfEmpty = () => {
    if (watched.size > 0 || !stopTimer) return;
    stopTimer();
    stopTimer = undefined;
  };

  return {
    watch(target, onIdle) {
      const before = remembered.get(target.key);
      const entry: Watched = before ? { target, onIdle, ...before } : { target, onIdle, output: target.outputMark(), quietSince: now(), wakes: 0 };
      watched.set(target.key, entry);
      stopTimer ??= forkCancelableInterval(sampleMs, () => void tick());
      void check(entry).catch((error: unknown) => options.report?.(error));
      return () => {
        if (watched.get(target.key) === entry) {
          remember(entry);
          watched.delete(target.key);
        }
        stopIfEmpty();
      };
    },
    watching: () => [...watched.keys()],
    dispose() {
      watched.clear();
      stopIfEmpty();
    },
  };
};

const formatQuiet = (ms: number): string => {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} min`;
  const hours = Math.round((minutes / 60) * 10) / 10;
  return `${hours} h`;
};

/** The words a task is woken with when a command it left running looks stuck. */
export const commandIdleWakeLines = (notice: CommandIdleNotice, stopHow: string): string[] => [
  notice.stdinWait
    ? `No output for ${formatQuiet(notice.quietMs)}, and it is waiting for input on its stdin; its processes have used no CPU, disk, network or GPU since.`
    : `No output for ${formatQuiet(notice.quietMs)}, and its processes have used no CPU, disk, network or GPU since: it may be stuck, or waiting on something outside this computer.`,
  `It is still running. If it is stuck, ${stopHow}. If it is waiting on something slow, leave it: you hear about it again only after ${formatQuiet(notice.nextWakeAfterMs)} more of this, or when it ends.`,
];
