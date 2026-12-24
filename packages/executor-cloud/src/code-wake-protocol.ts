import { AGENT_MESSAGE_MAX_CHARS } from "@stella/contracts/agent-directory";

export const CODE_WAKE_PATH = "/internal/agents/code-wake";

export type CodeWakeAccess = Readonly<{ url: string; capability: string }>;

/** Starts the line a login card still with the user has among an agent's background work. */
export const LOGIN_CARD_WORK_PREFIX = "the login card ";

/** One piece of background work, as the agent waiting on it reads it. */
export const backgroundWorkName = (command: string): string =>
  command.startsWith(LOGIN_CARD_WORK_PREFIX) ? `the user's answer to ${command.split(" (call ")[0]}` : `your background command \`${command}\``;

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
export const CODE_WAKE_TEXT_MAX_CHARS = AGENT_MESSAGE_MAX_CHARS * 2;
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
