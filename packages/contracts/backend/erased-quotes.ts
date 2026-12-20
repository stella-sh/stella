/** What an erase looked for, so that each of the person's computers looks for the same in its own chats and helpers. */
export type ErasedQuotesCalls = {
  /** The lists this computer hasn't cleaned its copies with yet. */
  "erasedQuotes.forComputer": {
    args: { deviceId: string };
    /** `now` by the cloud's clock, which the times in a list are from. `chatsClean`: no chat in the cloud still has to be looked through. `said`: what the person said again in any chat since, as `ErasedRuns` with the time they did. */
    result: { lists: Array<{ listId: string; parts: number; chatsClean: boolean; said?: unknown }>; now: number; /** Looking is stopped for now, for every account. */ paused?: true };
  };
  /** One part of a list; all of them joined are the JSON of a `KeptErasedQuotes`. */
  "erasedQuotes.read": {
    args: { listId: string; part: number };
    result: { text: string };
  };
  "erasedQuotes.confirm": {
    args: { deviceId: string; listId: string };
    result: null;
  };
};
