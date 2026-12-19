/** The line Stella's memory context (and memory upkeep's brief) carries after the user erased Memory. */
export const memoryErasedNote = (erasedAt: number): string =>
  `Memory was erased at ${new Date(erasedAt).toISOString().slice(0, 16).replace("T", " ")} UTC: what it held before is gone. Conversations from before then stay; save something said in them only if the user asks for that thing.`;
