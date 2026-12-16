/** The note Stella gets when a task's workspace could not be saved and its container is held to retry it. */
export const unsavedWorkspaceNote = (threadId: string, unsaved: { world?: string; drive?: string }): string => {
  const reason = (unsaved.world ?? unsaved.drive ?? "").replace(/\s+/gu, " ").slice(0, 300);
  return `[NOT SAVED: task ${threadId}'s ${unsaved.world ? "workspace" : "Drive"} changes from its last run could not be saved (${reason}). They are kept in its cloud workspace and the save is retried; you are told when they are saved or if they are lost. Tell the user.]`;
};
