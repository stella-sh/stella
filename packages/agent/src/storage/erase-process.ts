import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { EraseRound, EraseScope } from "./erase-rows.ts";

export type EraseRequest = { file: string; scope: EraseScope; copy: boolean };
export type EraseAnswer = { rows: number; threads: string[] } | { round: EraseRound };

/** How long one round changes rows with the chat closed. */
export const ERASE_ROUND_MS = 800;

/** How long to wait for a round: the chat stays closed until it ends. */
const ROUND_LIMIT_MS = 30_000;
/** How long to wait for what nobody else waits on: looking through a store, or changing a saved copy. */
const LOOK_LIMIT_MS = 15 * 60_000;
/** How long a process that was ended gets to let go of the store. */
const LET_GO_MS = 2_000;

/** How to start `runtime/worker/erase-rows.ts`. */
export type EraseCommand = { command: string; args: string[]; env: NodeJS.ProcessEnv };

/** One store's clean-up in its own process. `stop` ends it, whatever it is doing; SQLite rolls back an unfinished round. */
export type EraseProcess = {
  /** What was found; asking again looks through the store again. */
  look(): Promise<{ rows: number; threads: string[] }>;
  round(): Promise<EraseRound>;
  stop(): void;
};

export function startErase({ command, args, env }: EraseCommand, request: EraseRequest): EraseProcess {
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let said = "";
  child.stderr.on("data", (chunk: Buffer) => {
    said = `${said}${chunk.toString()}`.slice(-2_000);
  });
  child.stdin.on("error", () => undefined);
  child.on("error", (error) => {
    said ||= error.message;
  });
  const stop = () => {
    child.kill("SIGKILL");
  };
  const stopped = () => new Error(`Cleaning ${request.file} stopped: ${said.trim() || "no answer"}`);
  const next = async <T extends EraseAnswer>(limitMs: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        said = `no answer in ${limitMs / 1000} s`;
        stop();
        timer = setTimeout(() => reject(stopped()), LET_GO_MS);
      }, limitMs);
    });
    try {
      const line = await Promise.race([answers.next(), late]);
      if (line.done) throw stopped();
      return JSON.parse(line.value) as T;
    } finally {
      clearTimeout(timer);
    }
  };
  child.stdin.write(`${JSON.stringify(request)}\n`);
  let looked = false;
  return {
    look: async () => {
      if (looked) child.stdin.write("look\n");
      looked = true;
      return await next<Extract<EraseAnswer, { rows: number }>>(LOOK_LIMIT_MS);
    },
    round: async () => {
      if (!request.copy) child.stdin.write("apply\n");
      return (await next<Extract<EraseAnswer, { round: EraseRound }>>(request.copy ? LOOK_LIMIT_MS : ROUND_LIMIT_MS)).round;
    },
    stop,
  };
}