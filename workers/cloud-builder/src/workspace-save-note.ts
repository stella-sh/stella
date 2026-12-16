/** The note Stella gets when a task's workspace could not be saved and its container is held to retry it. */
export const unsavedWorkspaceNote = (threadId: string, unsaved: { world?: string; drive?: string }): string => {
  const reason = (unsaved.world ?? unsaved.drive ?? "").replace(/\s+/gu, " ").slice(0, 300);
  return `[NOT SAVED: task ${threadId}'s ${unsaved.world ? "workspace" : "Drive"} changes from its last run could not be saved (${reason}). They are kept in its cloud workspace and the save is retried; you are told when they are saved or if they are lost. Tell the user.]`;
};

/**
 * The task's container ended before its last save and no save could be tried, so nothing is known to be lost: changes
 * since the turn began may be missing. Addressed to whoever reads the task's notes, who checks before telling the user.
 */
export const agentGoneBeforeSaveNote = (threadId: string, startedAt?: number): string => {
  const since = startedAt
    ? `since its run began at ${new Date(startedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`
    : "since its last save";
  return `[MAY BE MISSING: task ${threadId}'s cloud container ended before a last save of its workspace, so changes it made ${since} may be missing; whether it changed anything is not known. Before telling the user anything, check the task's workspace files (or ask the task to) and redo whatever is missing.]`;
};
