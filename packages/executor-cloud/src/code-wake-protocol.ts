// The wire between a cloud task's code keeper (in its container) and the cloud builder, which wakes that task when its
// background work ends. Dependency-free: the builder's worker imports it too.

export const CODE_WAKE_PATH = "/internal/agents/code-wake";

export type CodeWakeAccess = Readonly<{ url: string; capability: string }>;

export type CodeWakeRequest = {
  threadId: string;
  eventId: string;
  text: string;
  remaining: number;
  incarnation: string;
  revision: number;
};

export type BackgroundWorkFence = { incarnation: string; revision: number };

export type CodeWakeResponse = { ok: true } | { ok: false; error: string; gone?: true };

export type AgentBackgroundWork = BackgroundWorkFence & {
  running: number;
  commands: string[];
  restartEventId: string;
};

export const BACKGROUND_WORK_COMMANDS_MAX = 8;
/** The owner store's limit for a message's text. */
export const CODE_WAKE_TEXT_MAX_CHARS = 16_000;
export const BACKGROUND_WORK_COMMAND_CHARS = 200;

export const stoppedBackgroundWorkText = (commands: readonly string[], reason: "restart" | "limit"): string =>
  [
    reason === "limit"
      ? "[wake: Background work you started in your cloud workspace ran past the limit for background work there, so it was stopped and will not report.]"
      : "[wake: Your cloud workspace restarted (a Stella update, a restart, or a stop), and that stopped background work you had started there before it finished, so it will not report.]",
    ...(commands.length > 0 ? ["", "Stopped, so it did not finish:", ...commands.map((command) => `- \`${command}\``)] : []),
    "",
    "If you were waiting on one of them, check directly whether what it was for has happened. Start again any you still need (a code cell's variables are gone too).",
  ].join("\n");
