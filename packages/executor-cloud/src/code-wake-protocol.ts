// The wire between a cloud task's code keeper (in its container) and the cloud builder, which wakes that task when its
// background work ends. Dependency-free: the builder's worker imports it too.

/** The cloud-builder route a keeper wakes its thread through, under the thread's code-wake capability. */
export const CODE_WAKE_PATH = "/internal/agents/code-wake";

export type CodeWakeAccess = Readonly<{ url: string; capability: string }>;

export type CodeWakeRequest = {
  threadId: string;
  /** `background-exit:`, `background-idle:` or `restart-shells:<digest>`: the same event is delivered once. */
  eventId: string;
  text: string;
  /** Background work still outstanding once this event is told (running, or ended and not yet acknowledged). */
  remaining: number;
  /** The keeper's run and its background-work revision when it sent this: a hold settles only on a current pair. */
  incarnation: string;
  revision: number;
};

/** What fences a container hold: the keeper's run and the revision of its background work. */
export type BackgroundWorkFence = { incarnation: string; revision: number };

export type CodeWakeResponse = { ok: true } | { ok: false; error: string; gone?: true };

/** A turn that ended with background work still running (its container is held for it until that work ends). */
export type AgentBackgroundWork = BackgroundWorkFence & {
  /** Outstanding: running, or ended and not yet acknowledged by the task. */
  running: number;
  /** What runs (commands and code cells, shortened), for the notice if the container stops under it. */
  commands: string[];
  /** The id a restart notice for this work carries, so the builder's notice and the keeper's are one event. */
  restartEventId: string;
};

export const BACKGROUND_WORK_COMMANDS_MAX = 8;
/** The owner store's limit for a message's text. */
export const CODE_WAKE_TEXT_MAX_CHARS = 16_000;
export const BACKGROUND_WORK_COMMAND_CHARS = 200;

/** The notice for background work a stopped container took with it, when nothing more about it is known. */
export const stoppedBackgroundWorkText = (commands: readonly string[], reason: "restart" | "limit"): string =>
  [
    reason === "limit"
      ? "[wake: Background work you started in your cloud workspace ran past the limit for background work there, so it was stopped and will not report.]"
      : "[wake: Your cloud workspace restarted (a Stella update, a restart, or a stop), and that stopped background work you had started there before it finished, so it will not report.]",
    ...(commands.length > 0 ? ["", "Stopped, so it did not finish:", ...commands.map((command) => `- \`${command}\``)] : []),
    "",
    "If you were waiting on one of them, check directly whether what it was for has happened. Start again any you still need (a code cell's variables are gone too).",
  ].join("\n");
