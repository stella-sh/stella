export const CLAUDE_KEEPER_DIRECTORY = "/home/stella-host-state/claude-keepers";

export const CLAUDE_KEEPER_IDLE_MS = 120_000;
export const CLAUDE_KEEPER_PREWARM_IDLE_MS = 210_000;

export type ClaudeKeeperState = {
  mac: string;
  credentials: string;
  files: string;
  /**
   * The login and session folders themselves: the process sees them through
   * bind mounts made when it started, so a folder replaced since (even with
   * the same contents) is one it can no longer see.
   */
  folders: string;
  prewarmed?: true;
};

export type ClaudeKeeperSpawn = {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
};

export type ClaudeKeeperRequest =
  | {
      t: "attach";
      key: string;
      reusable: boolean;
      state: ClaudeKeeperState | null;
      spawn?: ClaudeKeeperSpawn;
    }
  | { t: "write"; data: string }
  | { t: "park"; stateRoot: string }
  | { t: "release"; state: ClaudeKeeperState }
  | { t: "kill" };

export type ClaudeKeeperFreshReason =
  | "none"
  | "unreusable"
  | "key"
  | "state"
  | "exited";

export type ClaudeKeeperEvent =
  | {
      t: "attached";
      reused: boolean;
      fresh: ClaudeKeeperFreshReason;
      differs?: string[];
      prewarmed?: true;
    }
  | { t: "line"; line: string }
  | { t: "exit"; code: number | null; signal: string | null; stderr: string }
  | { t: "parked" }
  | { t: "released" }
  | { t: "error"; message: string };
