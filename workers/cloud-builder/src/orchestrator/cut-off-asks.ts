import type { ChatTurnRequest } from "./types.js";

const KEY = "cutOffAsks";
const MAX_ASKS = 5;
const MAX_CHARS = 240;

/** A user's message whose turn ended before it was answered: for a newer message, or stopped by the user. */
type CutOffAsk = { turnId: string; text: string; stopped?: true; notedBy?: string };

type Storage = Pick<DurableObjectStorage, "get" | "put" | "delete">;

const read = async (storage: Storage): Promise<CutOffAsk[]> => (await storage.get<CutOffAsk[]>(KEY)) ?? [];

const write = async (storage: Storage, asks: CutOffAsk[]): Promise<void> => {
  if (asks.length > 0) await storage.put(KEY, asks);
  else await storage.delete(KEY);
};

const excerpt = (prompt: string): string => {
  const flat = prompt.replace(/\s+/gu, " ").trim();
  return flat.length > MAX_CHARS ? `${flat.slice(0, MAX_CHARS)}…` : flat;
};

/** The running turn ends for the user's next message: its ask (and any it carried) stays owed. */
export const recordCutOff = async (storage: Storage, turn: ChatTurnRequest): Promise<void> => {
  const asks = (await read(storage))
    .filter((ask) => ask.turnId !== turn.turnId)
    .map(({ notedBy, ...ask }) => (notedBy === turn.turnId ? ask : { ...ask, ...(notedBy ? { notedBy } : {}) }));
  if (!turn.hiddenMessage) asks.push({ turnId: turn.turnId, text: excerpt(turn.prompt) });
  await write(storage, asks.slice(-MAX_ASKS));
};

/** The hidden line for the user turn about to run, which now carries what is owed. */
export const noteCutOffs = async (storage: Storage, turnId: string): Promise<string | undefined> => {
  const asks = await read(storage);
  if (asks.length === 0) return undefined;
  await write(storage, asks.map((ask) => ({ ...ask, notedBy: turnId })));
  const quote = (list: CutOffAsk[]) => list.map((ask) => `"${ask.text}"`).join("; ");
  const owed = asks.filter((ask) => !ask.stopped);
  const stopped = asks.filter((ask) => ask.stopped);
  return [
    owed.length === 1
      ? `Your reply to the user's previous message was cut off when this one arrived, so they never got it: ${quote(owed)}. Answer it as well, unless this message changes or cancels it.`
      : owed.length > 1
        ? `Your replies to the user's previous ${owed.length} messages were cut off when newer ones arrived, so they never got them: ${quote(owed)}. Answer them as well, unless this message changes or cancels them.`
        : "",
    stopped.length > 0
      ? `The user stopped your reply to ${quote(stopped)}. Don't pick ${stopped.length === 1 ? "it" : "them"} up again unless they ask.`
      : "",
  ].filter(Boolean).join(" ");
};

/** A finished turn settles what it carried; a stopped one turns its own ask and what it carried into stopped asks. */
export const settleCutOffs = async (storage: Storage, turn: ChatTurnRequest, stopped: boolean): Promise<void> => {
  const asks = await read(storage);
  if (!stopped) {
    const kept = asks.filter((ask) => ask.notedBy !== turn.turnId);
    if (kept.length !== asks.length) await write(storage, kept);
    return;
  }
  const next: CutOffAsk[] = asks
    .filter((ask) => ask.turnId !== turn.turnId)
    .map(({ notedBy, ...ask }) => (notedBy === turn.turnId ? { ...ask, stopped: true as const } : { ...ask, ...(notedBy ? { notedBy } : {}) }));
  if (!turn.hiddenMessage) next.push({ turnId: turn.turnId, text: excerpt(turn.prompt), stopped: true });
  await write(storage, next.slice(-MAX_ASKS));
};
