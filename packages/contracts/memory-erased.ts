/**
 * The line Stella's memory context (and memory upkeep's brief) carries after the user erased Memory. Only about what to
 * save: told that what Memory held is gone, a model also says it doesn't know what the chat in front of it still says.
 */
export const memoryErasedNote = (erasedAt: number): string =>
  `Saved Memory was erased at ${new Date(erasedAt).toISOString().slice(0, 16).replace("T", " ")} UTC: what it held is gone. Conversations are not erased: use everything in them as usual. Just don't save something said before then to Memory unless the user asks for that thing.`;
