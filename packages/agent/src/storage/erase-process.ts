import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ErasedHere } from "../stella/erased-threads.ts";
import type { EraseRound, EraseScope, HeldEntry, LookedThrough } from "./erase-rows.ts";

export type EraseRequest = { file: string; scope: EraseScope; copy: boolean };
/** What the model would read of a conversation, to go on without quotes of its erased reports. */
export type HeldRequest = { file: string; conversationId: number; erased: Pick<ErasedHere, "at" | "skew"> & { here?: number }; held: HeldEntry[] };
/** What a look through a store found: how many rows change, the erased threads, and the helpers that quote them. */
export type EraseFound = { rows: number; threads: string[]; helpers: number[]; unsigned?: number; /** How far it looked, for a `QuotesScope`. */ looked?: LookedThrough };
export type EraseAnswer = EraseFound | { round: EraseRound } | { changed: HeldEntry[] };

/** How long one round changes rows with the chat closed. */
export const ERASE_ROUND_MS = 800;

/** How long to wait for a round: the chat stays closed until it ends. */
const ROUND_LIMIT_MS = 30_000;
/** How long to wait for what nobody else waits on: looking through a store, or changing a saved copy. */
const LOOK_LIMIT_MS = 15 * 60_000;
/** How long to wait for what the next message waits on. */
const HELD_LIMIT_MS = 10_000;
/** How long a process that was ended gets to let go of the store. */
const LET_GO_MS = 2_000;

/** How to start `runtime/worker/erase-rows.ts`. */
export type EraseCommand = { command: string; args: string[]; env: NodeJS.ProcessEnv };

/** One store's clean-up in its own process. `stop` ends it, whatever it is doing; SQLite rolls back an unfinished round. */
export type EraseProcess = {
  /** What was found; asking again looks through the store again. */
  look(): Promise<EraseFound>;
  round(): Promise<EraseRound>;
  stop(): void;
};

const talkTo = ({ command, args, env }: EraseCommand, request: EraseRequest | HeldRequest) => {
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let said = "";
  child.stderr.on("data", (chunk: Buffer) => {
    said = `${said}${chunk.toString()}`.slice(-2_000);
  });
  child.stdin.on("error", () => undefined);
  const stop = () => {
    child.kill("SIGKILL");
  };
  const stopped = () => new Error(`Cleaning ${request.file} stopped: ${said.trim() || "no answer"}`);
  // One that never started doesn't close its output either.
  const failed = new Promise<never>((_, reject) => {
    child.on("error", (error) => {
      said ||= error.message;
      reject(stopped());
    });
  });
  failed.catch(() => undefined);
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
      const line = await Promise.race([answers.next(), late, failed]);
      if (line.done) throw stopped();
      return JSON.parse(line.value) as T;
    } finally {
      clearTimeout(timer);
    }
  };
  child.stdin.write(`${JSON.stringify(request)}\n`);
  return { next, stop, say: (line: string) => child.stdin.write(`${line}\n`) };
};

/** The entries of `held` that change, each as it goes on. The message being sent waits for it. */
export async function quotesHeld(command: EraseCommand, request: HeldRequest): Promise<HeldEntry[]> {
  const { next, stop } = talkTo(command, request);
  try {
    return (await next<Extract<EraseAnswer, { changed: HeldEntry[] }>>(HELD_LIMIT_MS)).changed;
  } finally {
    stop();
  }
}

export function startErase(command: EraseCommand, request: EraseRequest): EraseProcess {
  const { next, stop, say } = talkTo(command, request);
  let looked = false;
  return {
    look: async () => {
      if (looked) say("look");
      looked = true;
      return await next<EraseFound>(LOOK_LIMIT_MS);
    },
    round: async () => {
      if (!request.copy) say("apply");
      return (await next<Extract<EraseAnswer, { round: EraseRound }>>(request.copy ? LOOK_LIMIT_MS : ROUND_LIMIT_MS)).round;
    },
    stop,
  };
}